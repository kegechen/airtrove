import type { StorageConfig, StorageGateway } from '../../ports'
import { DriveProofRequired, PlaybackRefusedError } from '../../ports'
import { joinPath, trimPath, walkFolders } from '../folder-walk'
import {
  type DriveContext,
  type DriveEntry,
  DriveError,
  type DriveFiles,
  type DrivePage,
  type DriveTree,
} from './client'

export function driveContext(config: StorageConfig, request: typeof fetch): DriveContext {
  return {
    credential: config.credentials.driveSession ?? '',
    shareCredential: config.credentials.shareSession,
    authMode: config.credentials.authMode,
    bucket: config.bucket,
    session: config.session,
    fetch: (input, init) =>
      request(input, {
        ...init,
        redirect: 'manual',
        signal: init?.signal ?? AbortSignal.timeout(init?.body instanceof ReadableStream ? 180_000 : 25_000),
      }),
  }
}

export async function driveCall<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof DriveProofRequired) throw error
    if (error instanceof PlaybackRefusedError) throw error
    if (error instanceof DriveError) throw new DriveError(error.reason, error.detail, { cause: error })
    throw new DriveError('unavailable')
  }
}

export function fileName(name: string) {
  if (!name || name.trim() !== name || name === '.' || name === '..' || /[\\/\p{Cc}]/u.test(name))
    throw new DriveError('invalid')
  return name
}

export function splitKey(key: string) {
  if (key.trim() !== key) throw new DriveError('invalid')
  const pieces = trimPath(key).split('/').map(fileName)
  return { name: pieces[pieces.length - 1], parent: pieces.slice(0, -1).join('/') }
}

export function checkPage(page: DrivePage, ids = new Set<string>()) {
  if (page.next !== null && !page.next.trim()) throw new DriveError('invalid')
  for (const item of page.items) {
    fileName(item.name)
    if (!item.id.trim() || ids.has(item.id) || !Number.isSafeInteger(item.sizeBytes) || item.sizeBytes < 0)
      throw new DriveError('invalid')
    ids.add(item.id)
  }
  return page
}

export async function* entryPages(tree: DriveTree, parentId: string, ids = new Set<string>()) {
  let cursor: string | null = null
  const seen = new Set<string>()
  for (let continuations = 0; continuations <= 500; continuations++) {
    const page = checkPage(await tree.list(parentId, cursor), ids)
    yield page.items
    cursor = page.next
    if (cursor === null) return
    if (seen.has(cursor)) throw new DriveError('invalid')
    seen.add(cursor)
  }
  throw new DriveError('invalid')
}

export async function entries(tree: DriveTree, parentId: string): Promise<DriveEntry[]> {
  const found: DriveEntry[] = []
  for await (const items of entryPages(tree, parentId)) found.push(...items)
  return found
}

export function named(items: DriveEntry[], name: string) {
  const matches = items.filter((item) => item.name === name)
  if (matches.length > 1) throw new DriveError('conflict')
  return matches.at(0)
}

export function folderId(drive: DriveFiles, path: string, create: true): Promise<string>
export function folderId(drive: DriveFiles, path: string, create?: boolean): Promise<string | null>
export async function folderId(drive: DriveFiles, path: string, create = false): Promise<string | null> {
  let parent = drive.rootId
  if (!path) return parent
  for (const step of path.split('/').map(fileName)) {
    const match = named(await entries(drive, parent), step)
    if (match && !match.folder) throw new DriveError('conflict')
    if (!match && !create) return null
    if (match) {
      parent = match.id
    } else {
      try {
        parent = await drive.createFolder(parent, step)
      } catch (error) {
        if (!(error instanceof DriveError) || error.reason !== 'conflict') throw error
        const concurrent = named(await entries(drive, parent), step)
        if (!concurrent?.folder) throw error
        parent = concurrent.id
      }
      if (!parent.trim()) throw new DriveError('invalid')
    }
  }
  return parent
}

export async function findFile(drive: DriveFiles, key: string) {
  const { name, parent } = splitKey(key)
  const id = await folderId(drive, parent)
  if (id === null) return null
  const match = named(await entries(drive, id), name)
  return match && !match.folder ? match : null
}

export async function listedFile(drive: DriveFiles, parentId: string, name: string, size: number) {
  const file = named(await entries(drive, parentId), name)
  if (!file) throw new DriveError('pending')
  if (file.folder || file.sizeBytes !== size) throw new DriveError('conflict')
  return file
}

export async function listFolderPage(drive: DriveFiles, folder: { id: string; path: string }, cursor: string | null) {
  const { items, next } = checkPage(await drive.list(folder.id, cursor))
  return {
    files: items
      .filter((item) => !item.folder)
      .map(({ id, name, sizeBytes, revision }) => ({
        key: joinPath(folder.path, name),
        objectId: id,
        name,
        sizeBytes,
        ...(revision ? { revision } : {}),
      })),
    folders: items.filter((item) => item.folder).map(({ id, name }) => ({ id, path: joinPath(folder.path, name) })),
    next,
  }
}

export type Files = (context: DriveContext) => DriveFiles
export const files = (client: Files, config: StorageConfig) => client(driveContext(config, fetch))
export function checkUrl(value: string) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password) throw new DriveError('invalid')
}

export function probe(client: Files): NonNullable<StorageGateway['probe']> {
  return (config) =>
    driveCall(async () => {
      const api = files(client, config)
      checkPage(await api.list(api.rootId, null))
    })
}

export function listFolders(client: Files): NonNullable<StorageGateway['listFolders']> {
  return (config, { parent }) =>
    driveCall(async () => {
      const api = files(client, config)
      const path = trimPath(parent)
      const id = await folderId(api, path)
      if (id === null) throw new DriveError('invalid')
      return (await entries(api, id))
        .filter((entry) => entry.folder)
        .map(({ name }) => ({ name, locator: joinPath(path, name) }))
    })
}

export function listFiles(client: Files): NonNullable<StorageGateway['listFiles']> {
  return (config, input) =>
    driveCall(async () => {
      const api = files(client, config)
      const path = trimPath(input.path)
      const id = input.cursor ? api.rootId : await folderId(api, path)
      if (id === null) return { files: [], cursor: null }
      return walkFolders({ id, path }, input.cursor, (folder, page) => listFolderPage(api, folder, page))
    })
}

export function locateUpload(client: Files): NonNullable<StorageGateway['locateUpload']> {
  return (config, key) => driveCall(async () => ((await findFile(files(client, config), key)) ? key : null))
}

export function download(client: Files): NonNullable<StorageGateway['createDownloadRequest']> {
  return (config, { objectKey }) =>
    driveCall(async () => {
      const api = files(client, config)
      const entry = await findFile(api, objectKey)
      if (!entry) throw new DriveError('invalid')
      const result = await api.download(entry)
      checkUrl(result.url)
      return result
    })
}

export function downloadRaw(client: Files): NonNullable<StorageGateway['createRawDownloadRequest']> {
  return (config, { objectKey }) =>
    driveCall(async () => {
      const api = files(client, config)
      const entry = await findFile(api, objectKey)
      if (!entry) throw new DriveError('invalid')
      const result = api.downloadRaw ? await api.downloadRaw(entry) : await api.download(entry)
      checkUrl(result.url)
      return result
    })
}

// [spec: downloads/hash-cache/look-ups/landing-undone]
export function removeFile(client: Files): NonNullable<StorageGateway['removeFile']> {
  return (config, file) =>
    driveCall(async () => {
      const api = files(client, config)
      const entry = await findFile(api, file.objectKey)
      if (!api.remove) throw new DriveError('invalid')
      const isTheFile = 'fileId' in file ? entry?.id === file.fileId : entry?.sizeBytes === file.sizeBytes
      if (entry && isTheFile) await api.remove(entry)
    })
}

export function readQuota(client: Files): NonNullable<StorageGateway['readQuota']> {
  return (config) =>
    driveCall(async () => {
      const api = files(client, config)
      const quota = await api.quota?.()
      if (!quota || !Number.isFinite(quota.totalBytes) || quota.totalBytes <= 0) return null
      const name = quota.account?.name?.trim() || null
      const tier = quota.account?.tier?.trim() || null
      return {
        totalBytes: Math.round(quota.totalBytes),
        usedBytes: Math.max(0, Math.round(Number.isFinite(quota.usedBytes) ? quota.usedBytes : 0)),
        ...(name || tier ? { account: { ...(name ? { name } : {}), ...(tier ? { tier } : {}) } } : {}),
      }
    })
}
