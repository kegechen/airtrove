import { Buffer } from 'node:buffer'
import { createHash, randomBytes, randomInt, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32 } from 'node:zlib'
import { z } from 'zod'
import { decryptConnectorPayload } from '../server/modules/platform/domain/connector-credentials'
import { deriveSecret } from '../server/modules/platform/domain/instance-secret'
import { baiduDrive } from '../server/modules/storage/gateways/drives/baidu'
import type { DriveContext, DriveEntry } from '../server/modules/storage/gateways/drives/client'
import { requestDrive } from '../server/modules/storage/gateways/drives/drive-request'
import { mobileWebDrive } from '../server/modules/storage/gateways/drives/mobile-web'
import { pan123WebDrive } from '../server/modules/storage/gateways/drives/pan123-web'
import { pikpakDrive } from '../server/modules/storage/gateways/drives/pikpak'
import { quarkWebDrive, ucWebDrive } from '../server/modules/storage/gateways/drives/quark-uc-web'
import { tianyiDrive } from '../server/modules/storage/gateways/drives/tianyi'
import { storageGateways } from '../server/modules/storage/gateways/storages'
import type {
  DigestRequest,
  DriveHashes,
  StorageConfig,
  StorageGateway,
  StorageOptions,
  StoredFileRequest,
} from '../server/modules/storage/ports'
import { cookieCloudSessionCredential } from '../server/modules/storage/usecases/cookie-cloud'
import type { CookieCloudSessions } from '../shared/settings'
import {
  isCookieCloudDrive,
  isCookieCloudPrimaryDrive,
  isDeviceDrive,
  isSessionDrive,
  STORAGE_KINDS,
  type StorageKind,
} from '../shared/types/storage'

const MiB = 1024 * 1024
const KiB = 1024
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
const uploadTimeoutMs = Number(process.env.DRIVE_SMOKE_UPLOAD_TIMEOUT_MS ?? 180_000)
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue }
class NodeFixedLengthStream extends TransformStream<Uint8Array, Uint8Array> {
  constructor(_length: number) {
    super()
  }
}
if (!('FixedLengthStream' in globalThis)) Object.assign(globalThis, { FixedLengthStream: NodeFixedLengthStream })
const nativeFetch = globalThis.fetch
const smokeFetch: typeof fetch = async (input, init) => {
  let nextInit = init
  const body = init?.body
  if (body instanceof ReadableStream) {
    const reader = body.getReader()
    const chunks: Uint8Array[] = []
    let length = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        length += value.byteLength
      }
    }
    const merged = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      merged.set(chunk, offset)
      offset += chunk.byteLength
    }
    nextInit = { ...init, body: merged }
  }
  return nativeFetch(input, nextInit)
}
globalThis.fetch = smokeFetch
const storageOptionsSchema = z.object({
  forcePathStyle: z.boolean().default(true),
  directories: z.record(z.string(), z.string()).optional(),
  folderPath: z.string().optional(),
  cookieCloud: z.boolean().optional(),
})

interface StorageRow {
  id: string
  name: string
  kind: StorageKind
  endpoint: string | null
  bucket: string | null
  region: string | null
  prefix: string | null
  credentials_encrypted: string
  options_json: string | null
}

interface ResolvedStorage {
  row: StorageRow
  config: StorageConfig
  gateway: StorageGateway
  raw: Record<string, unknown>
}

type CheckStatus = 'pass' | 'fail' | 'skip' | 'info'

interface CheckResult {
  name: string
  status: CheckStatus
  ms: number
  detail?: string
}

interface DriveReport {
  row: StorageRow
  checks: CheckResult[]
  quota?: { totalBytes: number; usedBytes: number; account?: { name?: string | null; tier?: string | null } | null }
  uploaded?: { small?: string; instant?: boolean | null; multipartParts?: number }
  cleanup?: string
}

interface Outcome<T = undefined> {
  value: T
  detail?: string
}

function errorText(error: unknown) {
  if (error instanceof Error) {
    const cause = 'cause' in error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
    return `${error.message}${cause}`
  }
  return String(error)
}

function human(bytes: number) {
  if (!Number.isFinite(bytes)) return String(bytes)
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(2)} MiB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

function parseDevVars(root: string) {
  const file = path.join(root, '.dev.vars')
  if (!fs.existsSync(file)) return {} as Record<string, string>
  const entries: Record<string, string> = {}
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const index = trimmed.indexOf('=')
    if (index <= 0) continue
    let value = trimmed.slice(index + 1).trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    entries[trimmed.slice(0, index).trim()] = value
  }
  return entries
}

function devDatabase(root: string) {
  const directory = path.join(root, '.wrangler/state/v3/d1/miniflare-D1DatabaseObject')
  if (!fs.existsSync(directory)) {
    throw new Error('No local D1 state found. Run pnpm dev once and connect the drives before running the diagnostics.')
  }
  const file = fs.readdirSync(directory).find((item) => item.endsWith('.sqlite') && item !== 'metadata.sqlite')
  if (!file) throw new Error('No local D1 database found in .wrangler/state/v3/d1/miniflare-D1DatabaseObject.')
  return path.join(directory, file)
}

async function loadRows(root: string) {
  const vars = parseDevVars(root)
  const secret = process.env.CRYPTO_SECRET?.trim() || vars.CRYPTO_SECRET?.trim()
  if (!secret) throw new Error('CRYPTO_SECRET is required in .dev.vars or the environment.')
  const db = new DatabaseSync(devDatabase(root), { readOnly: true, timeout: 5000 })
  const rowSchema = z.object({
    id: z.string(),
    name: z.string(),
    kind: z.enum(STORAGE_KINDS),
    endpoint: z.string().nullish(),
    bucket: z.string().nullish(),
    region: z.string().nullish(),
    prefix: z.string().nullish(),
    credentials_encrypted: z.string(),
    options_json: z.string().nullish(),
  })
  const rows = z
    .array(rowSchema)
    .parse(
      db
        .prepare(
          'SELECT id, name, kind, endpoint, bucket, region, prefix, credentials_encrypted, options_json FROM storages WHERE deleted_at IS NULL AND is_enabled = 1 ORDER BY kind, name',
        )
        .all(),
    )
  const encryptedSessions = z
    .object({ value_encrypted: z.string().optional() })
    .nullish()
    .parse(db.prepare('SELECT value_encrypted FROM site_settings WHERE key = ?').get('cookie_cloud_sessions'))
  db.close()
  const key = await deriveSecret(secret, 'connector-credentials')
  const sessions = encryptedSessions?.value_encrypted
    ? ((await decryptConnectorPayload(key, encryptedSessions.value_encrypted)) as CookieCloudSessions)
    : null
  return { rows: rows.filter((row): row is StorageRow => row.kind !== 's3'), secret, key, sessions }
}

function parseJson(value: string): JsonValue {
  try {
    const parsed: JsonValue = JSON.parse(value)
    return parsed
  } catch {
    throw new Error('invalid JSON value')
  }
}

function parseStorageOptions(value: string | null): StorageOptions {
  return storageOptionsSchema.parse(parseJson(value ?? '{}'))
}

function requiredUrl(raw: string) {
  const url = URL.parse(raw)
  if (!url || url.protocol !== 'https:' || url.username || url.password) throw new Error('unsafe URL')
  return url
}

function stringField(raw: Record<string, unknown>, name: string) {
  const value = raw[name]
  return typeof value === 'string' ? value : ''
}

async function resolveStorage(
  row: StorageRow,
  credentialsKey: string,
  sessions: CookieCloudSessions | null,
): Promise<ResolvedStorage> {
  const raw = (await decryptConnectorPayload(credentialsKey, row.credentials_encrypted)) as Record<string, unknown>
  const gateway = storageGateways[row.kind]
  let credentials: StorageConfig['credentials'] = { ...(raw as StorageConfig['credentials']) }
  if (isCookieCloudPrimaryDrive(row.kind) && raw.cookieCloud) {
    const session = cookieCloudSessionCredential(row.kind, sessions?.drives[row.kind])
    if (!session) throw new Error(`CookieCloud session is missing for ${row.kind}.`)
    credentials = { driveSession: session, shareSession: session, authMode: 'web' }
  } else {
    if (gateway.authorizeApplication && stringField(raw, 'clientId') && stringField(raw, 'clientSecret') && !stringField(raw, 'driveSession')) {
      const token = await gateway.authorizeApplication(stringField(raw, 'clientId'), stringField(raw, 'clientSecret'))
      credentials = { driveSession: token.accessToken }
    }
    if (isDeviceDrive(row.kind) && stringField(raw, 'refreshToken') && gateway.deviceAuth) {
      const tokens = await gateway.deviceAuth.refresh(
        {
          kind: row.kind,
          clientId: stringField(raw, 'clientId'),
          ...(stringField(raw, 'clientSecret') ? { clientSecret: stringField(raw, 'clientSecret') } : {}),
        },
        stringField(raw, 'refreshToken'),
      )
      credentials = { driveSession: tokens.accessToken }
    }
    if (isCookieCloudDrive(row.kind)) {
      const shareSession = cookieCloudSessionCredential(row.kind, sessions?.drives[row.kind])
      if (shareSession) credentials = { ...credentials, shareSession }
    }
  }
  const config: StorageConfig = {
    kind: row.kind,
    endpoint: row.endpoint ?? '',
    bucket: row.bucket ?? '',
    region: row.region ?? 'auto',
    prefix: row.prefix ?? null,
    credentials,
    options: parseStorageOptions(row.options_json),
    ...(isSessionDrive(row.kind)
      ? {
          uploadState: {
            storageId: row.id,
            seal: async (value: unknown) => JSON.stringify(value),
            open: async (sealed: string) => parseJson(sealed),
          },
        }
      : {}),
  }
  return { row, config, gateway, raw }
}

function digest(payload: Uint8Array, algorithm: 'md5' | 'sha1' | 'sha256') {
  return createHash(algorithm).update(payload).digest('hex')
}

function gcid(payload: Uint8Array) {
  const size = payload.length
  const blockSize = size <= 128 * MiB ? 256 * KiB : size <= 256 * MiB ? 512 * KiB : size <= 512 * MiB ? MiB : 2 * MiB
  const digestHash = createHash('sha1')
  for (let offset = 0; offset < size; offset += blockSize) {
    const block = payload.subarray(offset, Math.min(offset + blockSize, size))
    digestHash.update(createHash('sha1').update(block).digest())
  }
  return digestHash.digest('hex')
}

function driveHashes(payload: Uint8Array, request: DigestRequest | undefined): DriveHashes {
  const algorithms = request?.algorithms ?? []
  const result: DriveHashes = {}
  if (algorithms.includes('md5')) result.md5 = digest(payload, 'md5')
  if (algorithms.includes('sha1')) result.sha1 = digest(payload, 'sha1')
  if (algorithms.includes('sha256')) result.sha256 = digest(payload, 'sha256')
  if (algorithms.includes('prefixMd5')) result.prefixMd5 = digest(payload.subarray(0, Math.min(payload.length, 256 * KiB)), 'md5')
  if (algorithms.includes('prefixSha1')) result.prefixSha1 = digest(payload.subarray(0, Math.min(payload.length, 128 * KiB)), 'sha1')
  if (algorithms.includes('gcid')) result.gcid = gcid(payload)
  if (request?.partSizeBytes) {
    const partSize = request.partSizeBytes
    const parts: string[] = []
    for (let offset = 0; offset < payload.length; offset += partSize) {
      parts.push(digest(payload.subarray(offset, Math.min(offset + partSize, payload.length)), 'md5'))
    }
    result.partSizeBytes = partSize
    result.partMd5 = parts
  }
  return result
}

function payloadFor(kind: StorageKind, runId: string, size: number) {
  const seed = createHash('sha256').update(`${kind}:${runId}:${size}`).digest()
  const out = Buffer.alloc(size)
  for (let offset = 0; offset < size; offset += seed.length) seed.copy(out, offset)
  return out
}

function streamOf(payload: Uint8Array) {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(payload)
      controller.close()
    },
  })
}

async function uploadFile(
  config: StorageConfig,
  gateway: StorageGateway,
  key: string,
  payload: Buffer,
): Promise<{ instant: boolean; partCount: number; partSizeBytes?: number; etag?: string | null }> {
  if (!gateway.digests) throw new Error(`${config.kind} has no digest plan`)
  const started = await gateway.createMultipartUpload(config, {
    objectKey: key,
    fileName: key.split('/').at(-1) ?? key,
    totalBytes: payload.length,
    partSizeBytes: MiB,
    digests: driveHashes(payload, gateway.digests),
  })
  if (started.instant) return { instant: true, partCount: 0, etag: started.resultEtag ?? null }
  const partSizeBytes = started.partSizeBytes ?? MiB
  const partCount = Math.ceil(payload.length / partSizeBytes)
  const uploaded = new Map<number, string>()
  for (const part of started.uploadedParts ?? []) uploaded.set(part.partNumber, part.etag)
  const missing = Array.from({ length: partCount }, (_, index) => index + 1).filter((part) => !uploaded.has(part))
  for (const partNumber of missing) {
    const offset = (partNumber - 1) * partSizeBytes
    const chunk = payload.subarray(offset, Math.min(offset + partSizeBytes, payload.length))
    if (gateway.relayPart) {
      uploaded.set(
        partNumber,
        await gateway.relayPart(config, {
          objectKey: key,
          providerUploadId: started.providerUploadId,
          partNumber,
          size: chunk.length,
          body: streamOf(chunk),
        }),
      )
      continue
    }
    const grants =
      missing.length === 1 || !gateway.presignUploadParts
        ? [
            await gateway.presignUploadPart(config, {
              objectKey: key,
              providerUploadId: started.providerUploadId,
              partNumber,
              partSizeBytes,
              totalBytes: payload.length,
              expiresInSeconds: 900,
            }),
          ]
        : await gateway.presignUploadParts(config, {
            objectKey: key,
            providerUploadId: started.providerUploadId,
            partNumbers: missing,
            partSizeBytes,
            totalBytes: payload.length,
            expiresInSeconds: 900,
          })
    const grant = grants.find((item) => item.partNumber === partNumber)
    if (!grant) throw new Error(`missing upload grant for part ${partNumber}`)
    let response: Response
    try {
      response = await requestDrive(fetch, requiredUrl(grant.url), {
        method: grant.method,
        headers: grant.headers,
        body: new Uint8Array(chunk),
        signal: AbortSignal.timeout(uploadTimeoutMs),
      })
    } catch (error) {
      throw new Error(`part ${partNumber} (${human(chunk.length)}) PUT failed: ${errorText(error)}`)
    }
    const etag = response.headers.get('etag') ?? digest(chunk, 'md5')
    uploaded.set(partNumber, etag.replace(/^W\//u, ''))
  }
  const parts = Array.from({ length: partCount }, (_, index) => {
    const partNumber = index + 1
    const etag = uploaded.get(partNumber)
    if (!etag) throw new Error(`missing etag for part ${partNumber}`)
    return { partNumber, etag }
  })
  const completed = await gateway.completeMultipartUpload(config, {
    objectKey: key,
    providerUploadId: started.providerUploadId,
    parts,
  })
  return { instant: false, partCount, partSizeBytes, etag: completed.etag }
}

async function fetchRange(request: StoredFileRequest, range: string) {
  const response = await requestDrive(fetch, requiredUrl(request.url), {
    method: 'GET',
    headers: { ...request.headers, Range: range },
    signal: AbortSignal.timeout(60_000),
  })
  return { status: response.status, body: Buffer.from(await response.arrayBuffer()) }
}

async function verifyStoredFile(
  config: StorageConfig,
  gateway: StorageGateway,
  key: string,
  payload: Buffer,
): Promise<{ objectId?: string }> {
  const located = await gateway.locateUpload(config, key)
  if (located !== key) throw new Error(`locateUpload returned ${String(located)} for ${key}`)
  const parent = key.split('/').slice(0, -1).join('/')
  const name = key.split('/').at(-1) ?? key
  const page = await gateway.listFiles(config, { path: parent, cursor: null })
  const listed = page.files.find((file) => file.key === key || file.name === name)
  if (!listed || listed.sizeBytes !== payload.length) {
    throw new Error(`listFiles missing ${name} at ${payload.length} bytes`)
  }
  if (listed.key !== key) throw new Error(`listFiles returned unexpected key ${listed.key}`)
  return { objectId: listed.objectId }
}

async function downloadStoredFile(
  config: StorageConfig,
  gateway: StorageGateway,
  key: string,
  payload: Buffer,
): Promise<string> {
  const request = gateway.createDownloadLink
    ? { url: await gateway.createDownloadLink(config, { objectKey: key, expiresInSeconds: 300 }), headers: {} }
    : await gateway.createDownloadRequest!(config, { objectKey: key })
  if (payload.length <= MiB) {
    const full = await fetchRange(request, 'bytes=0-')
    if (!full.body.equals(payload)) throw new Error(`download content mismatch (${full.body.length} vs ${payload.length})`)
    return 'full'
  }
  const headLength = Math.min(32 * KiB, payload.length)
  const head = await fetchRange(request, `bytes=0-${headLength - 1}`)
  if (!head.body.equals(payload.subarray(0, headLength))) throw new Error('download head mismatch')
  const tailLength = Math.min(32 * KiB, payload.length)
  const tailStart = payload.length - tailLength
  const tail = await fetchRange(request, `bytes=${tailStart}-`)
  if (!tail.body.equals(payload.subarray(tailStart))) throw new Error('download tail mismatch')
  const middle = Math.floor(payload.length / 2)
  const middleStart = Math.max(0, middle - 16 * KiB)
  const middleEnd = Math.min(payload.length - 1, middle + 16 * KiB - 1)
  const body = await fetchRange(request, `bytes=${middleStart}-${middleEnd}`)
  if (!body.body.equals(payload.subarray(middleStart, middleEnd + 1))) throw new Error('download middle mismatch')
  return 'ranges'
}

async function step<T>(
  report: DriveReport,
  name: string,
  run: () => Promise<Outcome<T>>,
): Promise<T | undefined> {
  const startedAt = performance.now()
  try {
    const result = await run()
    report.checks.push({ name, status: 'pass', ms: Math.round(performance.now() - startedAt), ...(result.detail ? { detail: result.detail } : {}) })
    return result.value
  } catch (error) {
    if (process.env.DRIVE_SMOKE_DEBUG) console.error(`[${report.row.kind}:${name}]`, error)
    report.checks.push({ name, status: 'fail', ms: Math.round(performance.now() - startedAt), detail: errorText(error) })
    return undefined
  }
}

function skip(report: DriveReport, name: string, detail: string) {
  report.checks.push({ name, status: 'skip', ms: 0, detail })
}

function rawContext(config: StorageConfig): DriveContext {
  return { credential: String(config.credentials.driveSession ?? ''), fetch } as DriveContext
}

async function rootEntries(kind: StorageKind, config: StorageConfig): Promise<DriveEntry[]> {
  const context = rawContext(config)
  if (kind === 'quark') return (await quarkWebDrive(context).list('0', null)).items
  if (kind === 'uc') return (await ucWebDrive(context).list('0', null)).items
  if (kind === 'mobile') return (await mobileWebDrive(context).list('/', null)).items
  if (kind === '123pan') return (await pan123WebDrive(context).list('0', null)).items
  if (kind === 'tianyi') return (await tianyiDrive(context).list('-11', null)).items
  if (kind === 'pikpak') return (await pikpakDrive(context).list('*', null)).items
  if (kind === 'baidu') return (await baiduDrive(context).list('/', null)).items
  throw new Error(`Unsupported raw drive ${kind}`)
}

function signPan123(url: URL) {
  const shares = 'https://www.123865.com'
  const stamp = Math.floor(Date.now() / 1000)
  const minute = new Date((stamp + 8 * 3600) * 1000).toISOString().slice(0, 16).replace(/\D/gu, '')
  const name = crc32(minute.replace(/\d/gu, (digit) => 'adefghlmyi'[Number(digit)]))
  const nonce = randomInt(10_000_000)
  const resource = url.origin === shares ? url.pathname + url.search : url.pathname
  const value = crc32([stamp, nonce, resource, 'web', 3, name].join('|'))
  url.searchParams.set(String(name), `${stamp}-${nonce}-${value}`)
}

async function pan123Call(config: StorageConfig, endpoint: string, options: { query?: Record<string, string>; body?: Record<string, unknown> }) {
  const url = new URL(`/b/api${endpoint}`, 'https://api.123278.com')
  url.search = new URLSearchParams(options.query).toString()
  signPan123(url)
  const response = await fetch(url, {
    method: options.body ? 'POST' : 'GET',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${String(config.credentials.driveSession ?? '')}`,
      'App-Version': '3',
      Platform: 'web',
      Origin: 'https://yun.123pan.cn',
      Referer: 'https://yun.123pan.cn/',
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
  })
  const payload = (await response.json().catch(() => null)) as { code?: number; message?: string; data?: unknown } | null
  if (!response.ok || !payload || payload.code !== 0) {
    throw new Error(`123pan ${endpoint} failed HTTP ${response.status} ${payload?.code ?? ''} ${payload?.message ?? ''}`)
  }
  return payload.data
}

function mobileSign(body: string) {
  const stamp = new Date(Date.now() + 8 * 3_600_000).toISOString().slice(0, 19).replace('T', ' ')
  const nonce = randomBytes(8).toString('hex')
  const md5Text = (text: string) => createHash('md5').update(text).digest('hex')
  const sorted = Buffer.from([...encodeURIComponent(body)].sort().join('')).toString('base64')
  const signature = md5Text(md5Text(sorted) + md5Text(`${stamp}:${nonce}`)).toUpperCase()
  return `${stamp},${nonce},${signature}`
}

async function mobileCall(config: StorageConfig, url: string, body: Record<string, unknown>) {
  const token = String(config.credentials.driveSession ?? '')
  const authorization = token.trim().replace(/^Basic +/iu, '')
  const text = JSON.stringify(body)
  const device = '||9|7.14.0|chrome|120.0.0.0|||windows 10||zh-CN|||'
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/plain, */*',
      Authorization: `Basic ${authorization}`,
      Caller: 'web',
      'Cms-Device': 'default',
      'Content-Type': 'application/json',
      'Mcloud-Channel': '1000101',
      'Mcloud-Client': '10701',
      'Mcloud-Route': '001',
      'Mcloud-Sign': mobileSign(text),
      'Mcloud-Version': '7.14.0',
      Origin: 'https://yun.139.com',
      Referer: 'https://yun.139.com/',
      'X-DeviceInfo': device,
      'X-huawei-channelSrc': '10000034',
      'X-inner-ntwk': '2',
      'X-m4c-caller': 'PC',
      'X-m4c-src': '10002',
      'X-SvcType': '1',
      'X-Yun-Api-Version': 'v1',
      'X-Yun-App-Channel': '10000034',
      'X-Yun-Channel-Source': '10000034',
      'X-Yun-Client-Info': `${device}dW5kZWZpbmVk||`,
      'X-Yun-Module-Type': '100',
      'X-Yun-Svc-Type': '1',
    },
    body: text,
  })
  const payload = (await response.json().catch(() => null)) as {
    success?: boolean
    code?: string | number
    resultCode?: string | number
    message?: string
    data?: unknown
  } | null
  const codes = [payload?.code, payload?.resultCode].filter((code) => code !== undefined && code !== null).map(String)
  if (!response.ok || !payload || payload.success === false || codes.some((code) => !/^0+$/u.test(code))) {
    throw new Error(`mobile ${url.split('/').slice(-2).join('/')} failed HTTP ${response.status} ${payload?.message ?? ''}`)
  }
  return payload.data
}

async function deleteByKind(resolved: ResolvedStorage, entries: DriveEntry[], prefix: string) {
  const { row, config } = resolved
  const folder = entries.find((entry) => entry.folder && entry.name === prefix)
  if (!folder) return
  if (row.kind === 'quark' || row.kind === 'uc') {
    const api = row.kind === 'quark' ? 'https://drive-pc.quark.cn' : 'https://pc-api.uc.cn'
    const origin = row.kind === 'quark' ? 'https://pan.quark.cn' : 'https://drive.uc.cn'
    const pr = row.kind === 'quark' ? 'ucpro' : 'UCBrowser'
    const url = requiredUrl(`${api}/1/clouddrive/file/delete`)
    url.search = new URLSearchParams({ pr, fr: 'pc' }).toString()
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Cookie: String(config.credentials.driveSession ?? ''),
        Origin: origin,
        Referer: `${origin}/`,
        'User-Agent': UA,
      },
      body: JSON.stringify({ action: 'delete', filelist: [folder.id] }),
    })
    const payload = (await response.json().catch(() => null)) as { status?: number; code?: number } | null
    if (!response.ok || !payload || payload.status !== 200 || payload.code !== 0) {
      throw new Error(`${row.kind} delete failed HTTP ${response.status}`)
    }
    return
  }
  if (row.kind === 'baidu') {
    const url = requiredUrl('https://pan.baidu.com/rest/2.0/xpan/file')
    url.search = new URLSearchParams({
      method: 'filemanager',
      access_token: String(config.credentials.driveSession ?? ''),
      opera: 'delete',
      async: '0',
    }).toString()
    const response = await fetch(url, {
      method: 'POST',
      headers: { Accept: 'application/json', 'User-Agent': 'pan.baidu.com' },
      body: new URLSearchParams({ filelist: JSON.stringify([{ path: folder.id }]) }),
    })
    const payload = (await response.json().catch(() => null)) as { errno?: number } | null
    if (!response.ok || !payload || (payload.errno !== 0 && payload.errno !== -9)) {
      throw new Error(`baidu delete failed HTTP ${response.status} ${payload?.errno ?? ''}`)
    }
    return
  }
  if (row.kind === 'tianyi') {
    const form = new URLSearchParams({
      type: 'DELETE',
      targetFolderId: '',
      taskInfos: JSON.stringify([{ fileId: folder.id, fileName: prefix, isFolder: 1 }]),
    })
    const response = await fetch(`https://cloud.189.cn/api/open/batch/createBatchTask.action?noCache=${randomUUID()}`, {
      method: 'POST',
      headers: {
        Accept: 'application/json;charset=UTF-8',
        Cookie: String(config.credentials.driveSession ?? '').trim(),
        Referer: 'https://cloud.189.cn/',
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body: form,
    })
    const payload = (await response.json().catch(() => null)) as { res_code?: number; errorCode?: string; success?: boolean } | null
    if (!response.ok || !payload || payload.errorCode || (payload.res_code !== undefined && payload.res_code !== 0) || payload.success === false) {
      throw new Error(`tianyi delete failed HTTP ${response.status}`)
    }
    return
  }
  if (row.kind === 'mobile') {
    const token = String(config.credentials.driveSession ?? '')
    const account = Buffer.from(token.trim().replace(/^Basic +/iu, ''), 'base64').toString('utf8').split(':')[1] ?? ''
    const candidates: Array<[string, Record<string, unknown>]> = [
      ['https://personal-kd-njs.yun.139.com/hcy/file/batchDelete', { fileIds: [folder.id] }],
      ['https://personal-kd-njs.yun.139.com/hcy/recyclebin/batchTrash', { fileIds: [folder.id] }],
      ['https://yun.139.com/recyclebin/batchTrash', { fileIds: [folder.id] }],
      [
        'https://yun.139.com/orchestration/personalCloud/batchOprTask/v1.0/createBatchOprTask',
        {
          createBatchOprTaskReq: {
            taskType: 2,
            actionType: 201,
            taskInfo: { newCatalogID: '', contentInfoList: [], catalogInfoList: [folder.id] },
            commonAccountInfo: { account, accountType: 1 },
          },
        },
      ],
    ]
    let lastError: unknown = null
    for (const [url, body] of candidates) {
      try {
        await mobileCall(config, url, body)
        return
      } catch (error) {
        lastError = error
      }
    }
    throw lastError instanceof Error ? lastError : new Error('mobile delete failed')
  }
  if (row.kind === '123pan') {
    const data = (await pan123Call(config, '/file/list/new', {
      query: {
        limit: '100',
        next: '0',
        orderBy: 'file_id',
        orderDirection: 'desc',
        Page: '1',
        parentFileId: '0',
        driveId: '0',
        trashed: 'false',
        SearchData: '',
        OnlyLookAbnormalFile: '0',
        event: 'homeListFile',
        operateType: '4',
        inDirectSpace: 'false',
      },
    })) as { InfoList?: Array<Record<string, unknown>> } | null
    const rawFolder = data?.InfoList?.find((item) => item.FileName === prefix && item.Type === 1)
    if (!rawFolder) throw new Error('123pan smoke folder not found')
    await pan123Call(config, '/file/trash', {
      body: { driveId: 0, operation: true, fileTrashInfoList: [rawFolder] },
    })
    return
  }
  if (row.kind === 'pikpak') {
    const token = String(config.credentials.driveSession ?? '')
    let lastError: unknown = null
    for (const action of ['batchDelete', 'batchTrash']) {
      for (const host of ['https://api-drive.mypikpak.com', 'https://api-drive.mypikpak.net']) {
        try {
          const response = await fetch(`${host}/drive/v1/files:${action}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ ids: [folder.id] }),
          })
          const payload = (await response.json().catch(() => null)) as {
            error?: string
            error_code?: number
            code?: number
          } | null
          if (response.ok && !payload?.error && !payload?.error_code && !payload?.code) return
          lastError = new Error(`pikpak ${action} failed HTTP ${response.status}`)
        } catch (error) {
          lastError = error
        }
      }
    }
    throw lastError instanceof Error ? lastError : new Error('pikpak delete failed')
  }
  throw new Error(`Unsupported cleanup for ${row.kind}`)
}

async function cleanupSmoke(resolved: ResolvedStorage, prefix: string) {
  const entries = await rootEntries(resolved.row.kind, resolved.config)
  await deleteByKind(resolved, entries, prefix)
  for (let attempt = 0; attempt < 6; attempt++) {
    const folders = await resolved.gateway.listFolders!(resolved.config, { parent: '' })
    if (!folders.some((folder) => folder.name === prefix)) return purgeSmokeRecycle(resolved)
    await delay(400)
  }
  throw new Error(`${prefix} is still listed after cleanup`)
}

function isSmokeText(value: unknown) {
  return (
    typeof value === 'string' &&
    (value.includes('__airtrove_') || value.includes('airtrove-verify-') || value.includes('airtrove-probe'))
  )
}

async function purgeQuarkRecycle(resolved: ResolvedStorage) {
  const kind = resolved.row.kind
  if (kind !== 'quark' && kind !== 'uc') return 'no smoke items'
  const cookie = String(resolved.config.credentials.driveSession ?? '')
  const api = kind === 'quark' ? 'https://drive-pc.quark.cn' : 'https://pc-api.uc.cn'
  const origin = kind === 'quark' ? 'https://pan.quark.cn' : 'https://drive.uc.cn'
  const pr = kind === 'quark' ? 'ucpro' : 'UCBrowser'
  const headers = {
    Cookie: cookie,
    Referer: `${origin}/`,
    Origin: origin,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    'User-Agent': UA,
  }
  const itemSchema = z.object({ record_id: z.string(), file_name: z.string().optional() })
  const listSchema = z.object({
    status: z.int(),
    code: z.int(),
    data: z.object({ list: z.array(itemSchema), total: z.int().optional() }).optional(),
  })
  const resultSchema = z.object({ status: z.int(), code: z.int() })
  const records: string[] = []
  for (let page = 1; page <= 50; page++) {
    const url = new URL(`${api}/1/clouddrive/file/recycle/list`)
    url.search = new URLSearchParams({
      _page: String(page),
      _size: '100',
      pr,
      fr: 'pc',
      uc_param_str: '',
    }).toString()
    const response = await fetch(url, { headers })
    const parsed = listSchema.parse(await response.json())
    if (!response.ok || parsed.status !== 200 || parsed.code !== 0) {
      throw new Error(`${kind} recycle list failed HTTP ${response.status}`)
    }
    const list = parsed.data?.list ?? []
    for (const item of list) if (isSmokeText(item.file_name)) records.push(item.record_id)
    if (list.length < 100) break
  }
  if (!records.length) return 'no smoke items'
  for (let offset = 0; offset < records.length; offset += 100) {
    const url = new URL(`${api}/1/clouddrive/file/recycle/remove`)
    url.search = new URLSearchParams({ pr, fr: 'pc', uc_param_str: '' }).toString()
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ select_mode: 2, record_list: records.slice(offset, offset + 100) }),
    })
    const parsed = resultSchema.parse(await response.json())
    if (!response.ok || parsed.status !== 200 || parsed.code !== 0) {
      throw new Error(`${kind} recycle remove failed HTTP ${response.status}`)
    }
  }
  return `removed ${records.length}`
}

async function purgeTianyiRecycle(config: StorageConfig) {
  const cookie = String(config.credentials.driveSession ?? '').trim()
  const headers = {
    Accept: 'application/json;charset=UTF-8',
    Cookie: cookie,
    Referer: 'https://cloud.189.cn/web/main/recycle',
  }
  const entrySchema = z.looseObject({
    id: z.union([z.string(), z.number()]).optional(),
    fileId: z.union([z.string(), z.number()]).optional(),
    name: z.string().optional(),
    fileName: z.string().optional(),
    pathStr: z.string().optional(),
    type: z.string().optional(),
    isFolder: z.union([z.boolean(), z.number()]).optional(),
  })
  const listSchema = z.object({
    res_code: z.int(),
    count: z.int().optional(),
    fileList: z.array(entrySchema).optional(),
    folderList: z.array(entrySchema).optional(),
  })
  const listRecycle = async () => {
    const items: z.infer<typeof entrySchema>[] = []
    for (let page = 1; page <= 50; page++) {
      const response = await fetch(
        `https://cloud.189.cn/api/portal/listRecycleBinFilesV3.action?noCache=${randomUUID()}&pageNum=${page}&pageSize=200&iconOption=1&family=false`,
        { headers },
      )
      const parsed = listSchema.parse(await response.json())
      if (!response.ok || parsed.res_code !== 0) throw new Error(`tianyi recycle list failed HTTP ${response.status}`)
      const added = [...(parsed.fileList ?? []), ...(parsed.folderList ?? [])]
      items.push(...added)
      if (!added.length || (parsed.count !== undefined && items.length >= parsed.count)) break
    }
    return items
  }
  const all = await listRecycle()
  const smoke = all.filter((item) => isSmokeText(item.name) || isSmokeText(item.fileName) || isSmokeText(item.pathStr))
  if (!smoke.length) return 'no smoke items'
  const type = smoke.length === all.length ? 'EMPTY_RECYCLE' : 'CLEAR_RECYCLE'
  const taskInfos =
    type === 'EMPTY_RECYCLE'
      ? '[]'
      : JSON.stringify(
          smoke.map((item) => ({
            fileId: String(item.fileId ?? item.id ?? ''),
            fileName: String(item.name ?? item.fileName ?? ''),
            isFolder: item.isFolder === true || item.isFolder === 1 || item.type === 'folder' ? 1 : 0,
          })),
        )
  const taskSchema = z.object({ res_code: z.int(), taskId: z.union([z.string(), z.number()]) })
  const create = await fetch(`https://cloud.189.cn/api/open/batch/createBatchTask.action?noCache=${randomUUID()}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
    body: new URLSearchParams({ type, targetFolderId: '', taskInfos }),
  })
  const created = taskSchema.parse(await create.json())
  if (!create.ok || created.res_code !== 0) throw new Error(`tianyi recycle clear failed HTTP ${create.status}`)
  const checkSchema = z.object({
    res_code: z.int(),
    taskStatus: z.int(),
    failedCount: z.int().optional(),
  })
  let done = false
  for (let attempt = 0; attempt < 20; attempt++) {
    const check = await fetch(`https://cloud.189.cn/api/open/batch/checkBatchTask.action?noCache=${randomUUID()}`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: new URLSearchParams({ type, taskId: String(created.taskId) }),
    })
    const status = checkSchema.parse(await check.json())
    if (status.res_code !== 0) throw new Error('tianyi recycle task failed')
    if (status.taskStatus === 4) {
      if (status.failedCount) throw new Error('tianyi recycle task failed')
      done = true
      break
    }
    if (status.taskStatus !== 1 && status.taskStatus !== 3) throw new Error('tianyi recycle task rejected')
    await delay(400)
  }
  if (!done) throw new Error('tianyi recycle task pending')
  const remaining = await listRecycle()
  if (remaining.some((item) => isSmokeText(item.name) || isSmokeText(item.fileName) || isSmokeText(item.pathStr))) {
    throw new Error('tianyi smoke entries remain in recycle')
  }
  return `removed ${smoke.length}`
}

async function purgeMobileRecycle(config: StorageConfig) {
  const listSchema = z.object({
    items: z
      .array(z.looseObject({ fileId: z.string(), name: z.string().optional(), fileName: z.string().optional() }))
      .optional(),
    nextPageCursor: z.string().nullish(),
  })
  const collect = async () => {
    const smoke: string[] = []
    let cursor: string | null = null
    for (let page = 0; page < 50; page++) {
      const data = listSchema.parse(
        await mobileCall(config, 'https://personal-kd-njs.yun.139.com/hcy/recyclebin/list', {
          pageInfo: { pageSize: 100, pageCursor: cursor },
        }),
      )
      for (const item of data.items ?? []) {
        if (isSmokeText(item.name) || isSmokeText(item.fileName)) smoke.push(item.fileId)
      }
      if (!data.nextPageCursor) break
      cursor = data.nextPageCursor
    }
    return smoke
  }
  const ids = await collect()
  if (!ids.length) return 'no smoke items'
  await mobileCall(config, 'https://personal-kd-njs.yun.139.com/hcy/file/batchDelete', { fileIds: ids })
  for (let attempt = 0; attempt < 10; attempt++) {
    await delay(300)
    if (!(await collect()).length) return `removed ${ids.length}`
  }
  throw new Error('mobile smoke entries remain in recycle')
}

async function purgeBaiduRecycle(config: StorageConfig) {
  const cookie = String(config.credentials.shareSession ?? '')
  const accessToken = String(config.credentials.driveSession ?? '')
  if (!cookie || !accessToken) return 'skipped without browser session'
  const headers = {
    Cookie: cookie,
    'User-Agent': 'netdisk;7.0.0',
    Accept: 'application/json',
    Referer: 'https://pan.baidu.com/disk/main',
  }
  const listSchema = z.object({
    errno: z.int(),
    list: z.array(z.looseObject({ fs_id: z.union([z.string(), z.number()]), server_filename: z.string(), path: z.string() })).optional(),
  })
  const list = async () => {
    const response = await fetch('https://pan.baidu.com/api/recycle/list?num=100&page=1', { headers })
    const parsed = listSchema.parse(await response.json())
    if (!response.ok || parsed.errno !== 0) throw new Error(`baidu recycle list failed HTTP ${response.status}`)
    return parsed.list ?? []
  }
  const items = await list()
  const smoke = items.filter((item) => isSmokeText(item.server_filename) || isSmokeText(item.path))
  if (!smoke.length) return 'no smoke items'
  if (smoke.length !== items.length) throw new Error('baidu recycle contains unrelated files')
  const url = requiredUrl('https://pcs.baidu.com/rest/2.0/pcs/file')
  url.search = new URLSearchParams({ method: 'delete', type: 'recycle', access_token: accessToken }).toString()
  const response = await fetch(url, { method: 'POST', headers: { 'User-Agent': 'netdisk;7.0.0' } })
  if (!response.ok) throw new Error(`baidu recycle clear failed HTTP ${response.status}`)
  for (let attempt = 0; attempt < 10; attempt++) {
    await delay(300)
    if (!(await list()).some((item) => isSmokeText(item.server_filename) || isSmokeText(item.path))) {
      return `removed ${smoke.length}`
    }
  }
  throw new Error('baidu smoke entries remain in recycle')
}

async function purge123Recycle(config: StorageConfig) {
  const data = (await pan123Call(config, '/file/list/new', {
    query: {
      limit: '100',
      next: '0',
      orderBy: 'file_id',
      orderDirection: 'desc',
      Page: '1',
      parentFileId: '0',
      driveId: '0',
      trashed: 'true',
      SearchData: '',
      OnlyLookAbnormalFile: '0',
      event: 'homeListFile',
      operateType: '4',
      inDirectSpace: 'false',
    },
  })) as { InfoList?: Array<Record<string, unknown>> } | null
  const items = data?.InfoList ?? []
  const smoke = items.filter((item) => isSmokeText(item.FileName) || isSmokeText(item.Path))
  if (!smoke.length) return 'no smoke items'
  await pan123Call(config, '/file/delete', {
    body: {
      fileIdList: smoke.map((item) => ({ fileId: Number(item.FileId) })),
      event: 'recycleDelete',
      operatePlace: 1,
      RequestSource: null,
    },
  })
  return `removed ${smoke.length}`
}

async function purgeSmokeRecycle(resolved: ResolvedStorage) {
  switch (resolved.row.kind) {
    case 'quark':
    case 'uc':
      return purgeQuarkRecycle(resolved)
    case 'tianyi':
      return purgeTianyiRecycle(resolved.config)
    case 'mobile':
      return purgeMobileRecycle(resolved.config)
    case 'baidu':
      return purgeBaiduRecycle(resolved.config)
    case '123pan':
      return purge123Recycle(resolved.config)
    case 'pikpak':
      return 'no smoke items'
    default:
      return 'unsupported'
  }
}

function multipartSize(kind: StorageKind) {
  if (kind === 'baidu') return 4 * MiB + 64 * KiB
  if (kind === 'tianyi') return 10 * MiB + 64 * KiB
  if (kind === 'quark' || kind === 'uc') return 5 * MiB + 64 * KiB
  if (kind === '123pan') return 16 * MiB + 64 * KiB
  if (kind === 'mobile') return 100 * MiB + 64 * KiB
  if (kind === 'pikpak') return 16 * MiB + 64 * KiB
  return 2 * MiB + 64 * KiB
}

async function smokeDrive(resolved: ResolvedStorage, runId: string, options: { multipart: boolean }): Promise<DriveReport> {
  const { row, config, gateway } = resolved
  const report: DriveReport = { row, checks: [] }
  const prefix = `__airtrove_smoke_${runId}`
  let sample: { key: string } | undefined
  let cleanupDetail = ''
  try {
    await step(report, 'probe', async () => {
      await gateway.probe(config)
      return { value: undefined }
    })
    await step(report, 'quota', async () => {
      if (!gateway.readQuota) throw new Error('readQuota is not implemented')
      const value = await gateway.readQuota(config)
      if (!value) throw new Error('readQuota returned null')
      report.quota = value
      const account = [value.account?.name, value.account?.tier].filter(Boolean).join(' / ')
      return { value, detail: `${human(value.totalBytes)} used ${human(value.usedBytes)}${account ? ` (${account})` : ''}` }
    })
    await step(report, 'listFolders', async () => {
      if (!gateway.listFolders) throw new Error('listFolders is not implemented')
      const value = await gateway.listFolders(config, { parent: '' })
      return { value, detail: `${value.length} folders` }
    })
    await step(report, 'listFiles', async () => {
      const page = await gateway.listFiles(config, { path: '', cursor: null })
      const file = page.files.find((item) => !item.key.startsWith('__airtrove_')) ?? page.files[0]
      if (file) sample = { key: file.key }
      return { value: page.files, detail: `${page.files.length} files${page.cursor ? ' (more pages)' : ''}` }
    })
    if (sample) {
      await step(report, 'locate-sample', async () => {
        const located = await gateway.locateUpload(config, sample!.key)
        if (located !== sample!.key) throw new Error(`locateUpload returned ${String(located)}`)
        return { value: undefined }
      })
    } else {
      skip(report, 'locate-sample', 'no root file available')
    }

    const smallPayload = payloadFor(row.kind, runId, 96 * KiB)
    const smallKey = `${prefix}/${row.kind}/nested/small-${runId}.bin`
    const smallUpload = await step(report, 'upload-small', async () => {
      const value = await uploadFile(config, gateway, smallKey, smallPayload)
      report.uploaded = { ...report.uploaded, small: smallKey }
      return {
        value,
        detail: `${human(smallPayload.length)} ${value.instant ? 'instant' : `${value.partCount} part(s)`}`,
      }
    })
    if (smallUpload) {
      const smallVerify = await step(report, 'verify-small', async () => {
        const result = await verifyStoredFile(config, gateway, smallKey, smallPayload)
        return { value: result, detail: `${smallKey.split('/').at(-1)} listed` }
      })
      if (smallVerify) {
        await step(report, 'download-small', async () => {
          const mode = await downloadStoredFile(config, gateway, smallKey, smallPayload)
          return { value: undefined, detail: `${smallKey.split('/').at(-1)} ${mode}` }
        })
      } else {
        skip(report, 'download-small', 'verify-small failed')
      }
      const instantKey = `${prefix}/${row.kind}/nested/duplicate-${runId}.bin`
      const instant = await step(report, 'instant-upload', async () => {
        const value = await uploadFile(config, gateway, instantKey, smallPayload)
        report.uploaded = { ...report.uploaded, instant: value.instant }
        return {
          value,
          detail: value.instant ? 'instant hit' : `uploaded again (${value.partCount} part(s))`,
        }
      })
      if (instant) {
        const verified = await step(report, 'verify-instant', async () => {
          await verifyStoredFile(config, gateway, instantKey, smallPayload)
          return { value: true, detail: `${instantKey.split('/').at(-1)} listed` }
        })
        if (verified) {
          await step(report, 'download-instant', async () => {
            const mode = await downloadStoredFile(config, gateway, instantKey, smallPayload)
            return { value: undefined, detail: `${instantKey.split('/').at(-1)} ${mode}` }
          })
        } else {
          skip(report, 'download-instant', 'verify-instant failed')
        }
      } else {
        skip(report, 'verify-instant', 'instant-upload failed')
        skip(report, 'download-instant', 'instant-upload failed')
      }
    } else {
      skip(report, 'verify-small', 'upload-small failed')
      skip(report, 'download-small', 'upload-small failed')
      skip(report, 'instant-upload', 'upload-small failed')
      skip(report, 'verify-instant', 'upload-small failed')
      skip(report, 'download-instant', 'upload-small failed')
    }

    const abortPayload = payloadFor(row.kind, `${runId}-abort`, 16 * KiB)
    const abortKey = `${prefix}/${row.kind}/nested/abort-${runId}.bin`
    await step(report, 'abort-upload', async () => {
      if (!gateway.digests) throw new Error('digests is not implemented')
      const started = await gateway.createMultipartUpload(config, {
        objectKey: abortKey,
        fileName: abortKey.split('/').at(-1) ?? abortKey,
        totalBytes: abortPayload.length,
        partSizeBytes: MiB,
        digests: driveHashes(abortPayload, gateway.digests),
      })
      if (started.instant) return { value: undefined, detail: 'server treated probe as instant; abort skipped' }
      await gateway.abortMultipartUpload(config, { objectKey: abortKey, providerUploadId: started.providerUploadId })
      const located = await gateway.locateUpload(config, abortKey)
      if (located !== null) throw new Error('aborted upload became visible')
      return { value: undefined }
    })

    if (options.multipart) {
      const payload = payloadFor(row.kind, `${runId}-multipart`, multipartSize(row.kind))
      const key = `${prefix}/${row.kind}/nested/multipart-${runId}.bin`
      const multipart = await step(report, 'upload-multipart', async () => {
        const value = await uploadFile(config, gateway, key, payload)
        if (value.instant) throw new Error('random multipart payload was reported instant')
        if (value.partCount < 2) throw new Error(`expected multiple parts, got ${value.partCount} part(s) of ${human(value.partSizeBytes ?? 0)}`)
        report.uploaded = { ...report.uploaded, multipartParts: value.partCount }
        return {
          value,
          detail: `${human(payload.length)} in ${value.partCount} parts of ${human(value.partSizeBytes ?? 0)}`,
        }
      })
      if (multipart) {
        const verified = await step(report, 'verify-multipart', async () => {
          await verifyStoredFile(config, gateway, key, payload)
          return { value: true, detail: `${key.split('/').at(-1)} listed` }
        })
        if (verified) {
          await step(report, 'download-multipart', async () => {
            const mode = await downloadStoredFile(config, gateway, key, payload)
            return { value: undefined, detail: `${key.split('/').at(-1)} ${mode}` }
          })
        } else {
          skip(report, 'download-multipart', 'verify-multipart failed')
        }
      } else {
        skip(report, 'verify-multipart', 'upload-multipart failed')
        skip(report, 'download-multipart', 'upload-multipart failed')
      }
    } else {
      skip(report, 'upload-multipart', 'disabled')
      skip(report, 'verify-multipart', 'disabled')
      skip(report, 'download-multipart', 'disabled')
    }
  } finally {
    try {
      cleanupDetail = await cleanupSmoke(resolved, prefix)
      report.cleanup = 'removed'
    } catch (error) {
      report.cleanup = `failed: ${errorText(error)}`
      report.checks.push({ name: 'cleanup', status: 'fail', ms: 0, detail: errorText(error) })
    }
  }
  if (report.cleanup === 'removed') {
    report.checks.push({
      name: 'cleanup',
      status: 'pass',
      ms: 0,
      detail: `smoke folder removed; recycle ${cleanupDetail || 'checked'}`,
    })
  }
  return report
}

function formatReport(report: DriveReport) {
  const failed = report.checks.filter((check) => check.status === 'fail')
  const passed = report.checks.filter((check) => check.status === 'pass').length
  const quota = report.quota ? `${human(report.quota.totalBytes)} / ${human(report.quota.usedBytes)}` : ''
  const mark = failed.length ? 'FAIL' : 'PASS'
  const checks = `${passed}/${report.checks.filter((check) => check.status !== 'skip').length}`
  return `${mark} ${report.row.kind.padEnd(8)} ${report.row.name} | ${checks} checks | ${quota}${report.uploaded?.multipartParts ? ` | multipart ${report.uploaded.multipartParts} parts` : ''}${failed.length ? ` | failed: ${failed.map((check) => `${check.name} (${check.detail})`).join('; ')}` : ''}`
}

async function main() {
  const root = process.cwd()
  const onlyArg = process.argv.find((arg) => arg.startsWith('--only='))
  const only = onlyArg ? new Set(onlyArg.slice('--only='.length).split(',').filter(Boolean)) : null
  const multipart = !process.argv.includes('--no-multipart')
  const cleanupOnly = process.argv.includes('--cleanup-only')
  const { rows, key, sessions } = await loadRows(root)
  const selected = only ? rows.filter((row) => only.has(row.kind)) : rows
  if (!selected.length) {
    console.error('No connected drive storages found to test.')
    process.exit(1)
  }
  const runId = `${Date.now().toString(36)}-${randomUUID().slice(0, 6)}`
  console.log(`Drive smoke ${runId} | ${selected.map((row) => row.kind).join(', ')} | multipart=${multipart}`)
  const reports = await Promise.all(
    selected.map(async (row) => {
      if (cleanupOnly) {
        try {
          const resolved = await resolveStorage(row, key, sessions)
          const detail = await purgeSmokeRecycle(resolved)
          console.log(`CLEAN ${row.kind.padEnd(8)} ${row.name} | ${detail}`)
          return {
            row,
            checks: [{ name: 'recycle-cleanup', status: 'pass', ms: 0, detail }],
            cleanup: 'checked',
          } satisfies DriveReport
        } catch (error) {
          console.log(`FAIL  ${row.kind.padEnd(8)} ${row.name} | ${errorText(error)}`)
          return {
            row,
            checks: [{ name: 'recycle-cleanup', status: 'fail', ms: 0, detail: errorText(error) }],
            cleanup: 'failed',
          } satisfies DriveReport
        }
      }
      let report: DriveReport
      try {
        const resolved = await resolveStorage(row, key, sessions)
        report = await smokeDrive(resolved, runId, { multipart })
      } catch (error) {
        report = {
          row,
          checks: [{ name: 'setup', status: 'fail', ms: 0, detail: errorText(error) }],
          cleanup: 'not attempted',
        }
      }
      console.log(formatReport(report))
      return report
    }),
  )
  const failures = reports.flatMap((report) =>
    report.checks.filter((check) => check.status === 'fail').map((check) => `${report.row.kind}:${check.name}: ${check.detail ?? ''}`),
  )
  if (failures.length) {
    console.error(`Failures:\n${failures.join('\n')}`)
    process.exit(1)
  }
  console.log(cleanupOnly ? 'All smoke artifacts cleaned.' : 'All drive smoke checks passed.')
}

main().catch((error) => {
  console.error(errorText(error))
  process.exit(1)
})
