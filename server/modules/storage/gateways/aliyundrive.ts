import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { DownloadUploadPartGrant } from '@shared/types/storage'
import { z } from 'zod'
import type { StorageConfig, StorageFolder, StorageGateway, StoredFile } from '../ports'
import { ALIYUNDRIVE_OPENAPI } from './aliyundrive-oauth'
import { aliyunShareDrive } from './drives/aliyun-share'
import { listShareFiles, readShareRanges, transferShare } from './drives/share'
import { baseName, joinPath, listingFetch, trimPath, walkFolders } from './folder-walk'

const MAX_PARTS = 10_000
const MIN_PART_BYTES = 100 * 1024
const INITIAL_PARTS = 10
const UPLOAD_URL_TTL_MS = 50 * 60 * 1000
const PROOF_BYTES = 8
const MIN_DOWNLOAD_URL_TTL_SECONDS = 60
const DEFAULT_DOWNLOAD_URL_TTL_SECONDS = 3600
const MAX_DOWNLOAD_URL_TTL_SECONDS = 14_400
const LIST_LIMIT = 100

const item = z.object({
  file_id: z.string().regex(/\S/u),
  name: z
    .string()
    .regex(/\S/u)
    .refine((name) => !name.includes('/') && name !== '.' && name !== '..'),
  type: z.enum(['file', 'folder']),
  size: z.number().int().nonnegative().nullish(),
  content_hash: z.string().nullish(),
})
type Item = z.infer<typeof item>
const listing = z.object({ items: z.array(item), next_marker: z.string().nullish() })
const partInfo = z.object({ part_number: z.number().int().positive(), upload_url: z.string().url() })
const createdFile = z.object({
  file_id: z.string().regex(/\S/u),
  upload_id: z.string().nullish(),
  rapid_upload: z.boolean().nullish(),
  part_info_list: z.array(partInfo).nullish(),
})
const uploadedParts = z.object({
  uploaded_parts: z.array(z.object({ part_number: z.number().int().positive(), etag: z.string().nullish() })).nullish(),
  next_part_number_marker: z.union([z.string(), z.number()]).nullish(),
})
const uploadRef = z.object({ driveId: z.string(), fileId: z.string(), uploadId: z.string(), parentId: z.string() })
type UploadRef = z.infer<typeof uploadRef>
const driveInfo = z.object({
  resource_drive_id: z.string().nullish(),
  backup_drive_id: z.string().nullish(),
})

export class AliyunDriveStorageError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly code?: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'AliyunDriveStorageError'
  }
}

const MAX_CACHED_DRIVE_IDS = 64

class AliyunDriveApi {
  private driveId: Promise<string> | null = null

  constructor(
    private readonly fetchImpl: typeof fetch,
    private readonly config: StorageConfig,
    private readonly driveIdCache?: Map<string, string>,
  ) {}

  async call<T = unknown>(path: string, body: Record<string, unknown> = {}, retried = false): Promise<T> {
    const session = this.config.session
    if (!session) throw new AliyunDriveStorageError('The Aliyun Drive storage is not authorized.')
    const response = await this.fetchImpl(`${apiBase(this.config)}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${await session.accessToken()}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    if (response.status === 401 && !retried) {
      session.invalidate()
      return this.call(path, body, true)
    }
    const payload = (await response.json().catch(() => null)) as Record<string, unknown> | null
    if (!response.ok) {
      const code = typeof payload?.code === 'string' ? payload.code : undefined
      const message = typeof payload?.message === 'string' ? payload.message : undefined
      throw new AliyunDriveStorageError(
        `Aliyun Drive ${path.split('/').pop()} failed with HTTP ${response.status}${code ? ` (${code})` : ''}${message ? `: ${message}` : '.'}`,
        response.status,
        code,
      )
    }
    return payload as T
  }

  drive(): Promise<string> {
    this.driveId ??= this.resolveDrive(true)
    return this.driveId
  }

  probeDrive(): Promise<string> {
    return this.resolveDrive(false)
  }

  private async resolveDrive(useCache: boolean): Promise<string> {
    const bucket = this.config.bucket.trim()
    if (bucket !== 'resource' && bucket !== 'backup') return bucket
    if (useCache && this.driveIdCache) {
      const seed = await this.tokenSeed()
      if (seed) {
        const readKey = `${apiBase(this.config)}\0${bucket}\0${seed}`
        const cached = this.driveIdCache.get(readKey)
        if (cached) {
          this.driveIdCache.delete(readKey)
          this.driveIdCache.set(readKey, cached)
          return cached
        }
      }
    }
    const info = driveInfo.parse(await this.call('/adrive/v1.0/user/getDriveInfo'))
    const id = bucket === 'resource' ? info.resource_drive_id : info.backup_drive_id
    if (!id) {
      throw new AliyunDriveStorageError(
        `Airtrove is not authorized for the ${bucket} drive of this Aliyun Drive account.`,
        404,
      )
    }
    if (useCache && this.driveIdCache) {
      const writeSeed = await this.tokenSeed()
      if (writeSeed) {
        const writeKey = `${apiBase(this.config)}\0${bucket}\0${writeSeed}`
        if (!this.driveIdCache.has(writeKey) && this.driveIdCache.size >= MAX_CACHED_DRIVE_IDS) {
          const oldest = this.driveIdCache.keys().next().value
          if (oldest !== undefined) this.driveIdCache.delete(oldest)
        } else {
          this.driveIdCache.delete(writeKey)
        }
        this.driveIdCache.set(writeKey, id)
      }
    }
    return id
  }

  async byPath(path: string): Promise<Item | null> {
    const trimmed = trimPath(path)
    if (!trimmed) return { file_id: 'root', name: '/', type: 'folder' }
    try {
      return item.parse(
        await this.call('/adrive/v1.0/openFile/get_by_path', {
          drive_id: await this.drive(),
          file_path: `/${trimmed}`,
        }),
      )
    } catch (error) {
      if (isNotFound(error)) return null
      throw error
    }
  }

  async folderId(path: string): Promise<string | null> {
    const found = await this.byPath(path)
    if (!found) return null
    if (found.type !== 'folder') throw new AliyunDriveStorageError(`/${trimPath(path)} is a file, not a folder.`, 409)
    return found.file_id
  }

  async ensureFolder(path: string): Promise<string> {
    const existing = await this.folderId(path)
    if (existing) return existing
    let parentId = 'root'
    let current = ''
    for (const segment of trimPath(path).split('/')) {
      current = joinPath(current, segment)
      const found = await this.folderId(current)
      if (found) {
        parentId = found
        continue
      }
      const created = createdFile.parse(
        await this.call('/adrive/v1.0/openFile/create', {
          drive_id: await this.drive(),
          parent_file_id: parentId,
          name: segment,
          type: 'folder',
          check_name_mode: 'refuse',
        }),
      )
      parentId = created.file_id
    }
    return parentId
  }

  async list(parentId: string, marker: string | null, type?: 'folder') {
    const result = listing.safeParse(
      await this.call('/adrive/v1.0/openFile/list', {
        drive_id: await this.drive(),
        parent_file_id: parentId,
        limit: LIST_LIMIT,
        order_by: 'name',
        order_direction: 'ASC',
        ...(marker ? { marker } : {}),
        ...(type ? { type } : {}),
      }),
    )
    if (!result.success) throw new AliyunDriveStorageError('Aliyun Drive returned an invalid file listing.')
    return { items: result.data.items, next: result.data.next_marker || null }
  }

  async uploadUrls(ref: UploadRef, partNumbers: number[]): Promise<z.infer<typeof partInfo>[]> {
    const payload = z.object({ part_info_list: z.array(partInfo) }).parse(
      await this.call('/adrive/v1.0/openFile/getUploadUrl', {
        drive_id: ref.driveId,
        file_id: ref.fileId,
        upload_id: ref.uploadId,
        part_info_list: partNumbers.map((part_number) => ({ part_number })),
      }),
    )
    return payload.part_info_list
  }

  async complete(ref: UploadRef): Promise<string | null> {
    const completed = z.object({ file_id: z.string(), name: z.string(), content_hash: z.string().nullish() }).parse(
      await this.call('/adrive/v1.0/openFile/complete', {
        drive_id: ref.driveId,
        file_id: ref.fileId,
        upload_id: ref.uploadId,
      }),
    )
    await this.replaceSiblings(ref, completed.name)
    return completed.content_hash ?? null
  }

  async replaceSiblings(ref: Omit<UploadRef, 'uploadId'>, name: string): Promise<void> {
    let marker: string | null = null
    do {
      const result = await this.list(ref.parentId, marker)
      for (const sibling of result.items) {
        if (sibling.type === 'file' && sibling.name === name && sibling.file_id !== ref.fileId) {
          await this.trash(ref.driveId, sibling.file_id)
        }
      }
      if (result.next && result.next === marker)
        throw new AliyunDriveStorageError('Aliyun Drive returned a repeated page marker.')
      marker = result.next
    } while (marker)
  }

  async trash(driveId: string, fileId: string): Promise<void> {
    await this.call('/adrive/v1.0/openFile/recyclebin/trash', { drive_id: driveId, file_id: fileId })
  }

  async tokenSeed(): Promise<string | null> {
    const session = this.config.session
    return session ? rapidUploadSeed(await session.accessToken()) : null
  }
}

function rapidUploadSeed(accessToken: string): string {
  return createHash('md5').update(accessToken).digest('hex').slice(0, 16)
}

export function createAliyunDriveStorageGateway(
  fetchImpl: typeof fetch = (input, init) => globalThis.fetch(input, init),
  now: () => Date = () => new Date(),
): StorageGateway {
  const driveIdCache = new Map<string, string>()
  const api = (config: StorageConfig, request: typeof fetch = fetchImpl) =>
    new AliyunDriveApi(request, config, driveIdCache)
  const grant = (part: z.infer<typeof partInfo>): DownloadUploadPartGrant => ({
    partNumber: part.part_number,
    url: part.upload_url,
    method: 'PUT',
    expiresAt: now().getTime() + UPLOAD_URL_TTL_MS,
  })

  return {
    uploadMode: 'sequential',

    rapidUploadSeed,

    async probe(config) {
      await api(config).probeDrive()
    },

    async readQuota(config) {
      const space = z
        .object({ personal_space_info: z.object({ total_size: z.number(), used_size: z.number() }).nullish() })
        .parse(await api(config).call('/adrive/v1.0/user/getSpaceInfo'))
      const info = space.personal_space_info
      if (!info?.total_size) return null
      return { totalBytes: info.total_size, usedBytes: info.used_size }
    },

    async createMultipartUpload(config, input) {
      const drive = api(config)
      const key = trimPath(input.objectKey)
      const name = baseName(key)
      const parentId = await drive.ensureFolder(key.slice(0, -name.length))
      const partSizeBytes = Math.max(MIN_PART_BYTES, input.partSizeBytes, Math.ceil(input.totalBytes / MAX_PARTS))
      const partCount = Math.max(1, Math.ceil(input.totalBytes / partSizeBytes))
      const driveId = await drive.drive()
      const proven =
        input.contentHash && input.totalBytes > 0 && input.contentHash.seed === (await drive.tokenSeed())
          ? input.contentHash
          : null
      // [spec: storages/rearchive-replaces-file]
      const created = createdFile.parse(
        await drive.call('/adrive/v1.0/openFile/create', {
          drive_id: driveId,
          parent_file_id: parentId,
          name,
          type: 'file',
          check_name_mode: 'ignore',
          size: input.totalBytes,
          part_info_list: Array.from({ length: partCount }, (_, index) => ({ part_number: index + 1 })),
          // [spec: storages/aliyundrive-rapid-upload]
          ...(proven
            ? {
                content_hash_name: 'sha1',
                content_hash: proven.sha1,
                proof_code: proven.proof,
                proof_version: 'v1',
              }
            : {}),
        }),
      )
      if (proven) {
        console.info(
          JSON.stringify({
            event: 'storage.aliyundrive.rapid_upload',
            stored: created.rapid_upload === true,
            size: input.totalBytes,
          }),
        )
      }
      if (proven && created.rapid_upload) {
        const ref: UploadRef = { driveId, fileId: created.file_id, uploadId: created.upload_id ?? '', parentId }
        let resultEtag: string | null = proven.sha1
        if (created.upload_id) resultEtag = (await drive.complete(ref)) ?? proven.sha1
        else await drive.replaceSiblings(ref, name)
        return { providerUploadId: JSON.stringify(ref), partSizeBytes, partCount, instant: true, resultEtag }
      }
      if (!created.upload_id) throw new AliyunDriveStorageError('Aliyun Drive did not open an upload for the file.')
      const ref: UploadRef = { driveId, fileId: created.file_id, uploadId: created.upload_id, parentId }
      const isUnproven = input.contentHash !== undefined && input.contentHash.seed !== (await drive.tokenSeed())
      return {
        ...(isUnproven ? { isUnproven } : {}),
        providerUploadId: JSON.stringify(ref),
        partSizeBytes,
        partCount,
        initialParts: (created.part_info_list ?? []).slice(0, INITIAL_PARTS).map(grant),
      }
    },

    async presignUploadPart(config, input) {
      const [part] = await api(config).uploadUrls(parseRef(input.providerUploadId), [input.partNumber])
      if (!part || part.part_number !== input.partNumber) {
        throw new AliyunDriveStorageError(`Aliyun Drive gave no upload URL for part ${input.partNumber}.`)
      }
      return grant(part)
    },

    async presignUploadParts(config, input) {
      const parts = await api(config).uploadUrls(parseRef(input.providerUploadId), input.partNumbers)
      return parts.filter((part) => input.partNumbers.includes(part.part_number)).map(grant)
    },

    async completeMultipartUpload(config, input) {
      return { etag: await api(config).complete(parseRef(input.providerUploadId)) }
    },

    // [spec: storages/parts-in-order-resumed]
    async listUploadedParts(config, input) {
      const drive = api(config)
      const ref = parseRef(input.providerUploadId)
      const uploaded = new Map<number, string>()
      let marker: string | null = null
      do {
        let listed: unknown
        try {
          listed = await drive.call('/adrive/v1.0/openFile/listUploadedParts', {
            drive_id: ref.driveId,
            file_id: ref.fileId,
            upload_id: ref.uploadId,
            ...(marker ? { part_number_marker: marker } : {}),
          })
        } catch (error) {
          if (isNotFound(error)) return null
          throw error
        }
        const page = uploadedParts.parse(listed)
        for (const part of page.uploaded_parts ?? []) uploaded.set(part.part_number, part.etag ?? '')
        const next = page.next_part_number_marker ? String(page.next_part_number_marker) : null
        if (next && next === marker) throw new AliyunDriveStorageError('Aliyun Drive returned a repeated part marker.')
        marker = next
      } while (marker)
      return [...uploaded].sort(([a], [b]) => a - b).map(([partNumber, etag]) => ({ partNumber, etag }))
    },

    lookedUpHashes: () => ['sha1'],

    // [spec: downloads/hash-cache/look-ups/spot-check-answered]
    async proveContent(config, { sizeBytes, sha1, read, signal }) {
      const seed = await api(config).tokenSeed()
      if (!seed || sizeBytes === 0) return null
      const offset = Number(BigInt(`0x${seed}`) % BigInt(sizeBytes))
      const bytes = await read({ offset, length: Math.min(PROOF_BYTES, sizeBytes - offset) }, signal)
      return bytes && { sha1: sha1.toUpperCase(), proof: Buffer.from(bytes).toString('base64'), seed }
    },

    // [spec: downloads/hash-cache/look-ups/landing-undone]
    async removeFile(config, file) {
      const drive = api(config)
      const found = await drive.byPath(file.objectKey)
      if (found?.type !== 'file') return
      const isTheFile =
        'fileId' in file ? found.file_id === parseRef(file.fileId).fileId : (found.size ?? 0) === file.sizeBytes
      if (isTheFile) await drive.trash(await drive.drive(), found.file_id)
    },

    async abortMultipartUpload(config, input) {
      const ref = parseRef(input.providerUploadId)
      try {
        await api(config).call('/adrive/v1.0/openFile/delete', { drive_id: ref.driveId, file_id: ref.fileId })
      } catch (error) {
        if (!isNotFound(error)) throw error
      }
    },

    async createDownloadLink(config, input) {
      const drive = api(config)
      const found = await drive.byPath(input.objectKey)
      if (found?.type !== 'file') {
        throw new AliyunDriveStorageError(`/${trimPath(input.objectKey)} is not in the Aliyun Drive storage.`, 404)
      }
      const expireSec = Number.isFinite(input.expiresInSeconds)
        ? Math.max(MIN_DOWNLOAD_URL_TTL_SECONDS, Math.min(MAX_DOWNLOAD_URL_TTL_SECONDS, Math.trunc(input.expiresInSeconds)))
        : DEFAULT_DOWNLOAD_URL_TTL_SECONDS
      const link = z.object({ url: z.string().url() }).parse(
        await drive.call('/adrive/v1.0/openFile/getDownloadUrl', {
          drive_id: await drive.drive(),
          file_id: found.file_id,
          expire_sec: expireSec,
        }),
      )
      const parsed = new URL(link.url)
      if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
        throw new AliyunDriveStorageError('Aliyun Drive returned an unsafe download URL.')
      }
      return parsed.href
    },

    async listFiles(config, input) {
      const drive = api(config, listingFetch(fetchImpl))
      const path = trimPath(input.path)
      let root = { id: '', path }
      if (!input.cursor) {
        const id = await drive.folderId(path)
        if (!id) throw new AliyunDriveStorageError(`/${path} is not a folder in the Aliyun Drive storage.`, 404)
        root = { id, path }
      }
      const folders: { id: string; path: string }[] = []
      const batch = await walkFolders(
        root,
        input.cursor,
        async (folder, page) => {
          const result = await drive.list(folder.id, page)
          const files: StoredFile[] = []
          const children: { id: string; path: string }[] = []
          for (const entry of result.items) {
            if (entry.type === 'folder') children.push({ id: entry.file_id, path: joinPath(folder.path, entry.name) })
            else files.push(storedFile(entry, folder.path))
          }
          folders.push(...children)
          return { files, folders: children, next: result.next }
        },
        now,
      )
      return { ...batch, folders }
    },

    async listFolders(config, input) {
      const drive = api(config)
      const parent = trimPath(input.parent)
      const parentId = await drive.folderId(parent)
      if (!parentId) throw new AliyunDriveStorageError(`/${parent} is not a folder in the Aliyun Drive storage.`, 404)
      const folders: StorageFolder[] = []
      let marker: string | null = null
      do {
        const result = await drive.list(parentId, marker, 'folder')
        for (const entry of result.items) {
          if (entry.type === 'folder') folders.push({ name: entry.name, locator: joinPath(parent, entry.name) })
        }
        if (result.next && result.next === marker)
          throw new AliyunDriveStorageError('Aliyun Drive returned a repeated page marker.')
        marker = result.next
      } while (marker)
      return folders
    },

    listShareFiles: listShareFiles(aliyunShareDrive),
    shareDigests: ['sha1'],
    readShareRanges: readShareRanges(aliyunShareDrive),
    transferShare: transferShare(aliyunShareDrive),

    async locateUpload(config, objectKey) {
      const found = await api(config).byPath(objectKey)
      return found?.type === 'file' ? objectKey : null
    },
  }
}

export const aliyunDriveStorageGateway: StorageGateway = createAliyunDriveStorageGateway()

function apiBase(config: StorageConfig): string {
  return (config.endpoint || ALIYUNDRIVE_OPENAPI).trim().replace(/\/+$/u, '')
}

function parseRef(providerUploadId: string): UploadRef {
  try {
    return uploadRef.parse(JSON.parse(providerUploadId))
  } catch (cause) {
    throw new AliyunDriveStorageError('Invalid Aliyun Drive upload reference.', undefined, undefined, { cause })
  }
}

function storedFile(entry: Item, folder: string): StoredFile {
  return {
    key: joinPath(folder, entry.name),
    objectId: entry.file_id,
    name: entry.name,
    sizeBytes: entry.size ?? 0,
    ...(entry.content_hash ? { revision: JSON.stringify(['aliyundrive', entry.file_id, entry.content_hash]) } : {}),
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof AliyunDriveStorageError && (error.status === 404 || Boolean(error.code?.startsWith('NotFound')))
  )
}
