import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { DigestRequest, StorageGateway } from '../../ports'
import { PlaybackRefusedError, type StoredFileRequest } from '../../ports'
import {
  type DriveClient,
  type DriveContext,
  type DriveEntry,
  DriveError,
  type DrivePage,
  saveUnconfirmed,
} from './client'
import {
  checked,
  cookie,
  downloadUrl,
  driveJson,
  driveText,
  md5,
  nonempty,
  requestDrive,
  sanitizeDetail,
  sha1,
  sizeBytes,
  upstreamDetail,
} from './drive-request'
import { abortUpload, beginUpload, finishUpload, signPart, signParts } from './multipart'
import { listShareFiles, readShareDigests, readShareRanges, transferShare } from './share'
import { download, downloadRaw, type Files, listFiles, listFolders, locateUpload, probe, readQuota, removeFile } from './tree'
import type { DrivePart, UploadFactory } from './upload'

const providers = {
  quark: {
    api: 'https://drive-pc.quark.cn',
    shareApi: 'https://drive-h.quark.cn',
    origin: 'https://pan.quark.cn',
    pr: 'ucpro',
    domain: 'quark.cn',
  },
  uc: {
    api: 'https://pc-api.uc.cn',
    shareApi: 'https://pc-api.uc.cn',
    origin: 'https://drive.uc.cn',
    pr: 'UCBrowser',
    domain: 'uc.cn',
  },
}

export type QuarkOrUC = keyof typeof providers
const status = z.object({ status: z.int(), code: z.int(), need_captcha: z.boolean().optional() })
const pageSize = 100
const fid = z.string().regex(/^[\w-]+$/)
const expires = z
  .int()
  .nonnegative()
  .refine((value) => value === 0 || value > Date.now())
  .optional()
const entry = z
  .object({
    fid,
    file_name: nonempty,
    file: z.boolean().optional(),
    dir: z.boolean().optional(),
    size: sizeBytes.optional(),
    updated_at: sizeBytes.optional(),
    md5: z.string().optional(),
    share_fid_token: nonempty.optional(),
  })
  .refine((file) => file.file !== file.dir)
const listing = z.object({
  data: z.object({
    list: z.array(entry),
    is_expire: z.boolean().optional(),
    share: z.object({ status: z.int(), expired_at: expires, partial_violation: z.boolean().optional() }).optional(),
  }),
  metadata: z.object({ _total: sizeBytes, _page: sizeBytes.optional(), _size: sizeBytes.optional() }),
})
const source = z.object({ code: nonempty, parentId: fid, token: nonempty })

const SAVE_POLLS = 10
const PLAY_RESOLUTIONS = ['4k', '2k', 'super', 'high', 'normal', 'low']
const VIDEO = /\.(?:mkv|mp4|m4v|mov|avi|wmv|flv|ts|m2ts|rmvb|webm|iso)$/i

type Options = { query?: Record<string, string>; body?: Record<string, unknown>; share?: boolean }

const SENSITIVE_KEY = /token|cookie|auth|sign|secret|password|session|pus|puus|uid|vcode|kps|url|link|callback/iu

function jsonObject(text: string): Record<string, unknown> | undefined {
  if (!text.trim()) return undefined
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

function needsCaptcha(value: unknown, depth = 0): boolean {
  if (depth > 3 || !value || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (record.need_captcha === true) return true
  return Object.values(record).some((item) => needsCaptcha(item, depth + 1))
}

function primitiveSummary(parsed: Record<string, unknown>): string | undefined {
  const entries: string[] = []
  for (const [key, value] of Object.entries(parsed)) {
    if (entries.length >= 5) break
    if (SENSITIVE_KEY.test(key)) continue
    const primitive = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
    if (!primitive) continue
    const text = String(value).trim()
    if (!text) continue
    entries.push(`${key}=${text}`)
  }
  const summary = sanitizeDetail(entries.join(' '))
  return summary || undefined
}

function textSnippet(text: string): string | undefined {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(text)
  const collapsed = (title ? title[1] : text).replace(/\s+/gu, ' ').trim().slice(0, 160)
  return collapsed ? sanitizeDetail(collapsed) : undefined
}

async function refusal(response: Response, reason: DriveError['reason']): Promise<DriveError> {
  if (response.status === 401 || response.status === 403) return new DriveError('authorization')
  if (response.status === 409) return new DriveError('conflict')
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get('location')
    const target = location ? URL.parse(location) : null
    const detail =
      target && (target.protocol === 'https:' || target.protocol === 'http:')
        ? `HTTP ${response.status} -> ${target.origin}${target.pathname}`
        : `HTTP ${response.status}`
    return new DriveError(reason, detail)
  }
  const text = await response.text().catch(() => '')
  const parsed = jsonObject(text)
  if (parsed) {
    if ([401, 403].includes(Number(parsed.status)) || [31001, 31004].includes(Number(parsed.code)))
      return new DriveError('authorization')
    if (needsCaptcha(parsed)) return new DriveError(reason, 'Quark requires a CAPTCHA.')
  }
  const outcome = response.status >= 500 ? 'unavailable' : reason
  const extracted = upstreamDetail(parsed ?? text)
  if (extracted) return new DriveError(outcome, `HTTP ${response.status}: ${extracted}`)
  if (parsed) {
    const summary = primitiveSummary(parsed)
    if (summary) return new DriveError(outcome, `HTTP ${response.status}: ${summary}`)
  } else if (text.trim()) {
    const snippet = textSnippet(text)
    if (snippet) return new DriveError(outcome, `HTTP ${response.status}: ${snippet}`)
  }
  return new DriveError(outcome, `HTTP ${response.status}`)
}

export function quarkApi(context: DriveContext, kind: QuarkOrUC) {
  const { api, shareApi, origin, pr, domain } = providers[kind]
  const userAgent =
    kind === 'quark'
      ? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) quark-cloud-drive/2.5.20 Chrome/100.0.4896.160 Electron/18.3.5.4-b478491100 Safari/537.36 Channel/pckk_other_ch'
      : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36'
  let session = checked(cookie, context.credential, 'authorization')
  function headers() {
    return { Cookie: session, Referer: `${origin}/`, 'User-Agent': userAgent }
  }
  async function call(path: string, { query, body, share }: Options = {}) {
    const url = URL.parse(`${share ? shareApi : api}/1/clouddrive/${path}`)
    if (!url) throw new DriveError('invalid')
    url.search = new URLSearchParams({ pr, fr: 'pc', ...query }).toString()
    const reason = share ? 'share' : 'rejected'
    let response: Response
    try {
      response = await context.fetch(url, {
        method: body ? 'POST' : 'GET',
        headers: { ...headers(), Origin: origin, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        redirect: 'manual',
      })
    } catch {
      throw new DriveError('unavailable')
    }
    if (!response.ok) {
      const error = await refusal(response, reason)
      await response.body?.cancel().catch(() => {})
      throw error
    }
    const payload = await driveJson(response)
    await response.body?.cancel().catch(() => {})
    const result = checked(status, payload)
    if ([401, 403].includes(result.status) || [31001, 31004].includes(result.code))
      throw new DriveError('authorization')
    if (result.status !== 200 || result.code !== 0 || result.need_captcha)
      throw new DriveError(reason, result.need_captcha ? 'Quark requires a CAPTCHA.' : upstreamDetail(payload))
    const cookies = response.headers.get('set-cookie')
    if (!cookies) return payload
    for (const [, key, value] of cookies.matchAll(/(?:^|,\s*)(__puus|__pus)=([^;,\s]+)/g)) {
      session = [...session.split(/;\s*/).filter((pair) => !pair.startsWith(`${key}=`)), `${key}=${value}`].join('; ')
    }
    return payload
  }
  return { call, headers, origin, domain }
}

type PlaybackDrive = DriveClient & { playVideo(file: DriveEntry): Promise<StoredFileRequest | null> }

function drive(kind: QuarkOrUC): (context: DriveContext) => PlaybackDrive {
  return (context) => {
    const { call, headers, origin, domain } = quarkApi(context, kind)
    const rootId = '0'

    async function play(id: string) {
      const payload = await call('file/v2/play', {
        body: { fid: id, resolutions: PLAY_RESOLUTIONS.join(','), supports: 'fmp4,m3u8' },
      })
      const video = z.object({
        resolution: z.string(),
        accessable: z.boolean().optional(),
        video_info: z.object({ url: nonempty.optional() }).optional(),
      })
      const { data } = checked(z.object({ data: z.object({ video_list: z.array(video) }) }), payload)
      const best = data.video_list
        .filter((item) => item.accessable !== false && item.video_info?.url)
        .sort((a, b) => PLAY_RESOLUTIONS.indexOf(a.resolution) - PLAY_RESOLUTIONS.indexOf(b.resolution))[0]
      return best?.video_info?.url ? downloadUrl(best.video_info.url, [domain]) : null
    }

    function playback(link: URL): StoredFileRequest {
      return {
        url: link.href,
        headers: headers(),
        getOnly: true,
        ...(link.pathname.endsWith('.m3u8') && { hls: { domains: [domain] } }),
      }
    }

    async function list(
      parentId: string,
      cursor: string | null,
      share?: { code: string; stoken: string },
    ): Promise<DrivePage> {
      const page = cursor === null ? 1 : checked(sizeBytes, cursor)
      if (!page) throw new DriveError('invalid')
      const common = {
        pdir_fid: parentId,
        _page: String(page),
        _size: String(pageSize),
        _fetch_total: '1',
        _sort: 'file_type:asc,file_name:asc',
      }
      const payload = share
        ? await call('share/sharepage/detail', {
            share: true,
            query: {
              pdir_fid: parentId,
              force: '0',
              _page: String(page),
              _size: '50',
              _fetch_banner: '1',
              _fetch_share: '1',
              _fetch_total: '1',
              _sort: 'file_type:asc,updated_at:desc',
              pwd_id: share.code,
              stoken: share.stoken,
            },
          })
        : await call('file/sort', { query: { ...common, fetch_all_file: '1' } })
      const { data, metadata } = checked(listing, payload)
      if (
        share &&
        (data.is_expire ||
          data.share?.partial_violation ||
          (data.share && data.share.status !== 1) ||
          (parentId === rootId && page === 1 && data.list.length === 0))
      )
        throw new DriveError('share')
      const limit = metadata._size ?? (share ? 50 : pageSize)
      if (
        !limit ||
        (metadata._page !== undefined && metadata._page !== page) ||
        (!data.list.length && (page - 1) * limit < metadata._total)
      )
        throw new DriveError('invalid')
      const items = data.list.map((file) => {
        const folder = file.dir ?? !file.file
        return {
          id: file.fid,
          name: file.file_name,
          folder,
          sizeBytes: folder ? 0 : checked(sizeBytes, file.size),
          ...(file.updated_at !== undefined && { revision: String(file.updated_at) }),
          ...(file.md5 && { digest: { algorithm: 'md5' as const, value: file.md5 } }),
          ...(share &&
            !folder && {
              extra: { code: share.code, parentId, token: checked(nonempty, file.share_fid_token, 'share') },
            }),
        }
      })
      return { items, next: page * limit < metadata._total ? String(page + 1) : null }
    }

    return {
      rootId,
      async quota() {
        const result = await call('member', {
          query: { fetch_subscribe: 'true', _ch: 'home', fetch_identity: 'true' },
        })
        const { data } = checked(
          z.object({
            data: z.object({
              total_capacity: z.coerce.number().nonnegative(),
              use_capacity: z.coerce.number().nonnegative(),
              member_type: z.string().optional(),
            }),
          }),
          result,
        )
        if (data.total_capacity <= 0) return null
        let name: string | undefined
        try {
          const accRes = await requestDrive(context.fetch, new URL(`${origin}/account/info?fr=pc&platform=pc`), {
            method: 'GET',
            headers: headers(),
          })
          const accJson = await driveJson(accRes)
          const parsed = z.object({ data: z.object({ nickname: nonempty.optional() }).optional() }).safeParse(accJson)
          if (parsed.success && parsed.data.data?.nickname) name = parsed.data.data.nickname
        } catch {
          name = undefined
        }
        const rawTier = data.member_type?.toUpperCase()
        const tier =
          rawTier === 'SUPER_VIP' || rawTier === 'EXP_SVIP'
            ? 'svip'
            : rawTier === 'VIP'
              ? 'vip'
              : rawTier === 'NORMAL'
                ? 'free'
                : undefined
        return {
          totalBytes: data.total_capacity,
          usedBytes: data.use_capacity,
          ...(name || tier ? { account: { ...(name ? { name } : {}), ...(tier ? { tier } : {}) } } : {}),
        }
      },
      list,
      async createFolder(parentId, name) {
        const result = await call('file', {
          body: { pdir_fid: parentId, file_name: name, dir_init_lock: false, dir_path: '' },
        })
        return checked(z.object({ data: z.object({ fid }) }), result).data.fid
      },
      async rename(file, name) {
        await call('file/rename', { body: { fid: file.id, file_name: name } })
      },
      async remove(file) {
        await call('file/delete', { body: { action_type: 1, exclude_fids: [], filelist: [file.id] } })
      },
      async download(file) {
        // [spec: cloud-drives/quark-playback]
        const transcode = kind === 'quark' && VIDEO.test(file.name) ? await play(file.id).catch(() => null) : null
        // [spec: cloud-drives/quark-hls-playback]
        if (transcode) return playback(transcode)
        const payload = await call('file/download', { body: { fids: [file.id] } })
        const link = z.object({ fid: z.literal(file.id).optional(), download_url: nonempty })
        const { data } = checked(z.object({ data: z.tuple([link]) }), payload)
        return { url: downloadUrl(data[0].download_url, [domain]).href, headers: headers(), getOnly: true }
      },
      async downloadRaw(file) {
        const payload = await call('file/download', { body: { fids: [file.id] } })
        const link = z.object({ fid: z.literal(file.id).optional(), download_url: nonempty })
        const { data } = checked(z.object({ data: z.tuple([link]) }), payload)
        return { url: downloadUrl(data[0].download_url, [domain]).href, headers: headers(), getOnly: true }
      },
      async playVideo(file: DriveEntry) {
        const link = await play(file.id)
        return link ? playback(link) : null
      },
      async openShare({ code, passcode }) {
        const payload = await call('share/sharepage/token', {
          share: true,
          body: { pwd_id: code, passcode: passcode ?? '' },
        })
        const { stoken } = checked(
          z.object({ data: z.object({ stoken: nonempty, expired_at: expires }) }),
          payload,
          'share',
        ).data
        async function sharedFile(file: DriveEntry) {
          const ref = checked(source, file.extra, 'share')
          if (file.folder || ref.code !== code) throw new DriveError('share')
          const payload = await call('file/download', {
            share: true,
            body: { fids: [file.id], pwd_id: code, stoken, fids_token: [ref.token] },
          })
          const item = z.object({
            fid: z.literal(file.id).optional(),
            md5: z.string().optional(),
            download_url: z.string().optional(),
          })
          return checked(z.object({ data: z.tuple([item]) }), payload, 'share').data[0]
        }
        return {
          rootId,
          list: (parentId, cursor) => list(parentId, cursor, { code, stoken }),
          ...(kind === 'uc' && {
            // [spec: requests/share-digest-trust]
            async digests(file) {
              const value = contentMd5((await sharedFile(file)).md5)
              return value ? [{ algorithm: 'md5' as const, value }] : []
            },
            async source(file) {
              const url = downloadUrl(checked(nonempty, (await sharedFile(file)).download_url, 'share'), [domain])
              return { url: url.href, headers: headers(), getOnly: true }
            },
          }),
          async save(parentId, files, destinationId) {
            if (!files.length) throw new DriveError('share')
            const tokens = files.map((file) => {
              const ref = checked(source, file.extra, 'share')
              if (file.folder || ref.parentId !== parentId || ref.code !== code) throw new DriveError('share')
              return ref.token
            })
            const reply = await call('share/sharepage/save', {
              share: true,
              body: {
                fid_list: files.map((file) => file.id),
                fid_token_list: tokens,
                to_pdir_fid: destinationId,
                pwd_id: code,
                stoken,
                pdir_fid: parentId,
                scene: 'link',
              },
            })
            const { task_id } = checked(z.object({ data: z.object({ task_id: nonempty }) }), reply).data
            for (let attempt = 0; attempt < SAVE_POLLS; attempt++) {
              const result = await saveUnconfirmed(
                call('task', { share: true, query: { task_id, retry_index: String(attempt) } }),
              )
              const task = checked(
                z.object({
                  data: z.object({ task_id: z.literal(task_id).optional(), status: z.int() }),
                  metadata: z.object({ tq_gap: sizeBytes.optional() }).optional(),
                }),
                result,
              )
              if (task.data.status === 2) return
              if (![0, 1].includes(task.data.status)) throw new DriveError('share')
              if (attempt < SAVE_POLLS - 1)
                await new Promise((resolve) => setTimeout(resolve, Math.min(task.metadata?.tq_gap ?? 500, 1500)))
            }
            throw new DriveError('pending')
          },
        }
      },
    }
  }
}

function contentMd5(value: string | undefined): string | null {
  if (!value) return null
  if (/^[a-f\d]{32}$/i.test(value)) return value.toLowerCase()
  const bytes = /^[A-Za-z\d+/]{22}==$/.test(value) ? Buffer.from(value, 'base64') : null
  return bytes?.length === 16 ? bytes.toString('hex') : null
}

export const quarkWebDrive = drive('quark')
export const ucWebDrive = drive('uc')

function declaredSize(headers: Headers, status: number): number {
  if (status === 206) {
    const match = /^bytes\s+\d+-\d+\/(\d+)$/iu.exec((headers.get('content-range') ?? '').trim())
    const total = match ? Number(match[1]) : Number.NaN
    if (!Number.isSafeInteger(total)) throw new DriveError('unavailable', 'HTTP 206')
    return total
  }
  const length = (headers.get('content-length') ?? '').trim()
  const total = /^\d+$/u.test(length) ? Number(length) : Number.NaN
  if (!Number.isSafeInteger(total)) throw new DriveError('unavailable', 'HTTP 200')
  return total
}

async function streamedSize(context: DriveContext, request: StoredFileRequest): Promise<number> {
  let response: Response
  try {
    response = await context.fetch(request.url, {
      method: 'GET',
      headers: { ...request.headers, Range: 'bytes=0-0' },
    })
  } catch {
    throw new DriveError('unavailable')
  }
  await response.body?.cancel().catch(() => {})
  if (response.status !== 200 && response.status !== 206) throw new DriveError('unavailable', `HTTP ${response.status}`)
  return declaredSize(response.headers, response.status)
}

// [spec: cloud-drives/uc-playback]
const ucFiles: Files = (context) => {
  const client = ucWebDrive(context)
  return {
    ...client,
    async download(file) {
      const own = await client.download(file)
      if (file.sizeBytes === 0) return own
      if ((await streamedSize(context, own)) === file.sizeBytes) return own
      let version: StoredFileRequest | null
      try {
        version = await client.playVideo(file)
      } catch (error) {
        if (error instanceof DriveError && error.reason === 'rejected') throw new PlaybackRefusedError()
        throw error
      }
      if (!version) throw new PlaybackRefusedError()
      return version
    },
    async downloadRaw(file) {
      const own = await (client.downloadRaw ? client.downloadRaw(file) : client.download(file))
      if (file.sizeBytes === 0) return own
      if ((await streamedSize(context, own)) === file.sizeBytes) return own
      throw new PlaybackRefusedError()
    },
  }
}

const mime = 'application/octet-stream'
const prepared = z.object({
  task_id: nonempty,
  auth_info: nonempty,
  upload_id: z.string().regex(/^[\w-]+$/),
  obj_key: z
    .string()
    .regex(/^[\w.-]+(?:\/[\w.-]+)*$/)
    .refine((value) => !value.split('/').some((s) => s === '.' || s === '..')),
  bucket: z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
  upload_url: z.string().regex(/^https?:\/\/(?:pds\.(?:quark|uc)\.cn|oss-[a-z0-9-]+\.aliyuncs\.com)\/?$/),
  callback: z.looseObject({ callbackUrl: nonempty, callbackBody: nonempty }),
})
const session = prepared.extend({ count: z.int().min(1).max(10000), md5 })
type Upload = z.infer<typeof session>

function manifest(parts: DrivePart[], count: number) {
  if (parts.length !== count) throw new DriveError('invalid')
  const entries = [...parts]
    .sort((a, b) => a.partNumber - b.partNumber)
    .map(({ partNumber, etag }, index) => {
      const match = /^(?:"([a-fA-F\d]{32})"|([a-fA-F\d]{32}))$/.exec(etag)
      if (!match || partNumber !== index + 1) throw new DriveError('invalid')
      return `<Part><PartNumber>${partNumber}</PartNumber><ETag>"${match[1] ?? match[2]}"</ETag></Part>`
    })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<CompleteMultipartUpload>${entries.join('')}</CompleteMultipartUpload>`
}

function hashContext(partNumber: number, partSizeBytes: number, state: string): string {
  const bits = BigInt(partNumber - 1) * BigInt(partSizeBytes) * 8n
  return Buffer.from(
    JSON.stringify({
      hash_type: 'sha1',
      h0: String(Number.parseInt(state.slice(0, 8), 16)),
      h1: String(Number.parseInt(state.slice(8, 16), 16)),
      h2: String(Number.parseInt(state.slice(16, 24), 16)),
      h3: String(Number.parseInt(state.slice(24, 32), 16)),
      h4: String(Number.parseInt(state.slice(32, 40), 16)),
      Nl: String(bits & 0xffffffffn),
      Nh: String(bits >> 32n),
      data: '',
      num: '0',
    }),
  ).toString('base64')
}

function upload(kind: QuarkOrUC): UploadFactory {
  return (context) => {
    const { call, origin } = quarkApi(context, kind)
    async function sign(state: Upload, method: 'PUT' | 'POST', query: string, body?: string, hashCtx?: string) {
      const host = URL.parse(state.upload_url)?.hostname
      if (!host) throw new DriveError('invalid')
      const url = URL.parse(`https://${state.bucket}.${host}/${state.obj_key}?${query}`)
      if (!url) throw new DriveError('invalid')
      const resource = `/${state.bucket}/${state.obj_key}?${query}`
      const date = new Date().toUTCString()
      const contentType = method === 'PUT' ? mime : 'application/xml'
      const digest = body ? createHash('md5').update(body).digest('base64') : ''
      const oss: Record<string, string> = { 'x-oss-date': date, 'x-oss-user-agent': 'aliyun-sdk-js/6.6.1' }
      if (hashCtx) oss['x-oss-hash-ctx'] = hashCtx
      if (body) oss['x-oss-callback'] = Buffer.from(JSON.stringify(state.callback)).toString('base64')
      const meta = [
        method,
        digest,
        contentType,
        date,
        ...Object.keys(oss)
          .sort()
          .map((key) => `${key}:${oss[key]}`),
        resource,
      ].join('\n')
      const auth = await call('file/upload/auth', {
        body: { task_id: state.task_id, auth_info: state.auth_info, auth_meta: meta },
      })
      const { data } = checked(
        z.object({ data: z.object({ auth_key: z.string().regex(/^OSS [\w-]+:[\w+/=-]+$/) }) }),
        auth,
      )
      const headers: Record<string, string> = { ...oss, Authorization: data.auth_key, Referer: `${origin}/` }
      if (contentType) headers['Content-Type'] = contentType
      if (digest) headers['Content-MD5'] = digest
      return { url, headers }
    }

    return {
      async start({ parentId, name, totalBytes, hashes }) {
        const proof = checked(z.object({ md5, sha1 }), hashes)
        const time = Date.now()
        const pre = await call('file/upload/pre', {
          body: {
            pdir_fid: parentId,
            file_name: name,
            dir_name: '',
            size: totalBytes,
            format_type: mime,
            parallel_upload: true,
            l_created_at: time,
            l_updated_at: time,
            ccp_hash_update: true,
          },
        })
        const { task_id } = checked(z.object({ data: z.object({ task_id: nonempty }) }), pre).data
        const result = await call('file/update/hash', { body: { ...proof, task_id } })
        const { finish, fid } = checked(
          z.object({ data: z.object({ finish: z.boolean(), fid: nonempty.optional() }) }),
          result,
        ).data
        if (finish) return { instant: true, resultEtag: proof.md5, state: null, fileId: fid }
        const { data, metadata } = checked(
          z.object({ data: prepared, metadata: z.object({ part_size: z.int().positive() }) }),
          pre,
        )
        const count = Math.ceil(totalBytes / metadata.part_size)
        return { partSizeBytes: metadata.part_size, state: checked(session, { ...data, count, md5: proof.md5 }) }
      },
      async grants(raw, partNumbers, hashStates) {
        const state = checked(session, raw)
        const numbers = checked(z.array(z.int().min(1).max(state.count)), partNumbers)
        return Promise.all(
          numbers.map(async (partNumber, index) => {
            const hashCtx =
              partNumber > 1 && hashStates
                ? hashContext(partNumber, hashStates.partSizeBytes, hashStates.sha1States[index])
                : undefined
            const expiresAt = Date.now() + 12 * 60 * 1000
            const { url, headers } = await sign(
              state,
              'PUT',
              `partNumber=${partNumber}&uploadId=${state.upload_id}`,
              undefined,
              hashCtx,
            )
            return { partNumber, url: url.href, headers, method: 'PUT' as const, expiresAt }
          }),
        )
      },
      async complete(raw, parts) {
        const state = checked(session, raw)
        const body = manifest(parts, state.count)
        const { url, headers } = await sign(state, 'POST', `uploadId=${state.upload_id}`, body)
        const response = await requestDrive(context.fetch, url, { method: 'POST', headers, body })
        const result = await driveText(response)
        if (response.status !== 200 || /<Error\b/.test(result))
          throw new DriveError('rejected', upstreamDetail(result) ?? `HTTP ${response.status}`)
        const reply = await call('file/upload/finish', { body: { task_id: state.task_id, obj_key: state.obj_key } })
        const { data } = checked(
          z.object({ data: z.object({ finish: z.boolean().optional(), fid: nonempty.optional() }).nullish() }),
          reply,
        )
        if (data?.finish === false) throw new DriveError('pending')
        return { resultEtag: state.md5, fileId: data?.fid }
      },
      async abort(raw) {
        const state = checked(session, raw)
        await call('file/upload/abort', { body: { task_id: state.task_id } })
      },
    }
  }
}

export const quarkWebUpload = upload('quark')
export const ucWebUpload = upload('uc')

const ucDigests: DigestRequest = { algorithms: ['md5', 'sha1'] }
const ucParts = signParts(ucWebUpload)
export const ucStorageGateway: StorageGateway = {
  needsPartHashState: () => true,
  digests: ucDigests,
  lookedUpHashes: () => ['md5', 'sha1'],
  removeFile: removeFile(ucWebDrive),
  listShareFiles: listShareFiles(ucWebDrive),
  shareDigests: ['md5'],
  readShareDigests: readShareDigests(ucWebDrive),
  readShareRanges: readShareRanges(ucWebDrive),
  transferShare: transferShare(ucWebDrive),
  probe: probe(ucWebDrive),
  readQuota: readQuota(ucWebDrive),
  listFolders: listFolders(ucWebDrive),
  listFiles: listFiles(ucWebDrive),
  locateUpload: locateUpload(ucWebDrive),
  createDownloadRequest: download(ucFiles),
  createRawDownloadRequest: downloadRaw(ucFiles),
  createMultipartUpload: beginUpload(ucWebDrive, ucWebUpload, ucDigests),
  presignUploadPart: signPart(ucParts),
  presignUploadParts: ucParts,
  completeMultipartUpload: finishUpload(ucWebDrive, ucWebUpload),
  abortMultipartUpload: abortUpload(ucWebUpload),
}
