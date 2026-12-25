import {
  jfLibraries,
  jfMediaFiles,
  jfMediaItemExternalIds,
  jfMediaItems,
  mediaItemArtworkChecks,
} from '@server/db/schema'
import { displayPath } from '@server/modules/storage'
import { type ItemKey, MediaCatalog, type StorageRegistry } from '@tftt/airfin-core'
import type { MediaInfo, MediaItemRow } from '@tftt/airfin-core/schema'
import { and, eq, exists, inArray, isNull, or, sql } from 'drizzle-orm'
import {
  bookKey,
  type CatalogItemType,
  type CatalogKey,
  catalogKeyOf,
  type ExternalId,
  mediaKeyOfIds,
  PROVIDERS,
  sourceSongKeyOf,
} from '../domain/item-keys'
import type {
  CatalogItemView,
  FileMediaInfo,
  FilePlacement,
  LibraryCatalog,
  LibraryCollection,
  LibraryFileRecord,
} from '../ports'
import { placeInCatalog } from './catalog-placement'
import { chunks, type Db, itemsByExternalIds, liveItem } from './jf'
import { createMediaFileRevisions } from './media-file-revisions'
import { createScanIndex } from './scan-index'

export const LIBRARIES: Record<LibraryCollection, { id: string; name: string }> = {
  movies: { id: '6a1f0c2e9b7d4e3a8c5f1b0d2e4a6c81', name: '电影' },
  tvshows: { id: '3d8b5e1a7c9f4b2d6e0a8c1f5b3d7e92', name: '剧集' },
  music: { id: '8c2e4f6a1b3d4c5e9f7a0b2c4d6e8f13', name: '音乐' },
  books: { id: '5b7d9f1a3c5e4d6f8a0b2c4e6f8a1b24', name: '图书' },
}
const LIBRARY_STORAGE_ID = 'library'

export function createLibraryCatalog(db: Db, storage?: StorageRegistry): LibraryCatalog & { catalog: MediaCatalog } {
  const catalog = new MediaCatalog(db, { storage })
  let librariesReady: Promise<void> | null = null

  const librariesInsert = () => {
    const now = Date.now()
    return db
      .insert(jfLibraries)
      .values(
        (Object.keys(LIBRARIES) as LibraryCollection[]).map((collectionType) => ({
          ...LIBRARIES[collectionType],
          collectionType,
          storageId: LIBRARY_STORAGE_ID,
          createdAt: now,
          updatedAt: now,
        })),
      )
      .onConflictDoNothing()
  }

  const ensureLibraries = () => {
    librariesReady ??= (async () => {
      await librariesInsert()
    })().catch((error: unknown) => {
      librariesReady = null
      throw error
    })
    return librariesReady
  }

  const place = async (placement: Omit<FilePlacement, 'mediaInfo'>): Promise<MediaItemRow[]> => {
    if (placement.items.length === 0) throw new Error('A placement needs an item.')
    const prelude = librariesReady ? [] : [librariesInsert()]
    if (librariesReady) await librariesReady
    const placed = await placeInCatalog(db, placement, LIBRARIES[placement.collection].id, prelude)
    librariesReady ??= Promise.resolve()
    return placed
  }

  const getFile = async (fileId: string): Promise<LibraryFileRecord | null> => {
    const [row] = await db
      .select({ file: jfMediaFiles, itemType: jfMediaItems.type })
      .from(jfMediaFiles)
      .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
      .where(and(eq(jfMediaFiles.id, fileId), isNull(jfMediaFiles.deletedAt), liveItem))
      .limit(1)
    return row ? toFileRecord(row.file, row.itemType) : null
  }

  const getFileByStorageRemote = async (storageId: string, remoteId: string): Promise<LibraryFileRecord | null> => {
    const [row] = await db
      .select({ file: jfMediaFiles, itemType: jfMediaItems.type })
      .from(jfMediaFiles)
      .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
      .where(
        and(
          eq(jfMediaFiles.storageId, storageId),
          eq(jfMediaFiles.remoteId, remoteId),
          isNull(jfMediaFiles.deletedAt),
          liveItem,
        ),
      )
      .limit(1)
    return row ? toFileRecord(row.file, row.itemType) : null
  }

  const isHeld = async (item: Pick<MediaItemRow, 'id'>): Promise<boolean> => {
    const [file] = await db
      .select({ id: jfMediaFiles.id })
      .from(jfMediaFiles)
      .where(and(eq(jfMediaFiles.itemId, item.id), isNull(jfMediaFiles.deletedAt)))
      .limit(1)
    if (file) return true
    const children = await db
      .select({ id: jfMediaItems.id })
      .from(jfMediaItems)
      .where(and(eq(jfMediaItems.parentId, item.id), liveItem))
    if (children.length === 0) return false
    for (const child of children) if (!(await isHeld(child))) return false
    return true
  }

  return {
    catalog,
    scanIndex: createScanIndex(db),
    ...createMediaFileRevisions(db),

    describe: async (placement) => (await place(placement)).map((item) => item.id),

    async file(placement, object) {
      const target = placement.items.at(-1)?.key
      if (target?.type === 'Audio' && target.provider === PROVIDERS.airmetaStandaloneSong) {
        const [bound] = await db
          .select({ file: jfMediaFiles, parent: jfMediaItems.parentId })
          .from(jfMediaFiles)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
          .where(
            and(
              eq(jfMediaFiles.storageId, object.storageId),
              eq(jfMediaFiles.remoteId, object.key),
              isNull(jfMediaFiles.deletedAt),
              liveItem,
            ),
          )
          .limit(1)
        if (bound?.parent) throw new Error('A standalone recording cannot replace an album track.')
      }
      const [filedOn] =
        target?.type === 'Audio'
          ? await db
              .select({ itemId: jfMediaItems.id })
              .from(jfMediaFiles)
              .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
              .where(
                and(
                  eq(jfMediaFiles.storageId, object.storageId),
                  eq(jfMediaFiles.remoteId, object.key),
                  isNull(jfMediaFiles.deletedAt),
                  eq(jfMediaItems.type, 'Audio'),
                  liveItem,
                ),
              )
              .limit(1)
          : []
      const holder = (await place(placement)).at(-1) as MediaItemRow
      const row = await catalog.addFile(holder.id, {
        storageId: object.storageId,
        remoteId: object.key,
        path: object.path,
        name: object.name,
        size: object.sizeBytes,
        mediaInfo: placement.mediaInfo as MediaInfo | undefined,
      })
      const record = toFileRecord(row, holder.type)
      return filedOn && filedOn.itemId !== holder.id ? { ...record, movedFrom: filedOn.itemId } : record
    },

    async fileSubtitle(object) {
      await ensureLibraries()
      const [library] = await db.select().from(jfLibraries).where(eq(jfLibraries.id, LIBRARIES.movies.id))
      await catalog.upsertFile(library, {
        storageId: object.storageId,
        remoteId: object.key,
        path: object.path,
        name: object.name,
        size: object.sizeBytes,
      })
    },

    async removeFile(fileId) {
      const file = await getFile(fileId)
      if (!file) return null
      await catalog.removeFile(file.storageId, { remoteId: file.key })
      return file
    },

    getFile,
    getFileByStorageRemote,

    async filesSharingObject(storageIds, key) {
      if (storageIds.length === 0) return []
      const normalized = displayPath(key.replace(/^\/+/u, ''))
      if (!normalized) return []
      const raw = sql<string>`ltrim(${jfMediaFiles.remoteId}, '/')`
      const remote = sql<string>`case
        when substr(${raw}, 1, 10) = 'folder-id:' and instr(${raw}, '/') = 0 and length(${raw}) > 10 then ''
        when substr(${raw}, 1, 10) = 'folder-id:' and instr(${raw}, '/') > 11 then substr(${raw}, instr(${raw}, '/') + 1)
        else ${raw}
      end`
      const rows = await db
        .select({ file: jfMediaFiles, itemType: jfMediaItems.type })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .where(
          and(
            inArray(jfMediaFiles.storageId, [...storageIds]),
            isNull(jfMediaFiles.deletedAt),
            liveItem,
            or(
              eq(remote, normalized),
              and(
                sql`length(${remote}) > length(${normalized})`,
                sql`substr(${remote}, -(length(${normalized}) + 1)) = '/' || ${normalized}`,
              ),
              and(
                sql`length(${remote}) < length(${normalized})`,
                sql`substr(${normalized}, -(length(${remote}) + 1)) = '/' || ${remote}`,
              ),
            ),
          ),
        )
      return rows.map((row) => toFileRecord(row.file, row.itemType))
    },

    backfillAudioRuntimes: (storageId, after) => catalog.backfillAudioRuntimes(storageId, after),

    async filedPaths(storageId, paths) {
      const filed = new Set<string>()
      for (const chunk of chunks([...new Set(paths)])) {
        const rows = await db
          .select({ path: jfMediaFiles.remotePath })
          .from(jfMediaFiles)
          .where(
            and(
              eq(jfMediaFiles.storageId, storageId),
              inArray(jfMediaFiles.remotePath, chunk),
              isNull(jfMediaFiles.deletedAt),
            ),
          )
        for (const row of rows) filed.add(row.path)
      }
      return filed
    },

    async filesOf(storageId) {
      const rows = await db
        .select({ file: jfMediaFiles, itemType: jfMediaItems.type })
        .from(jfMediaFiles)
        .innerJoin(jfMediaItems, eq(jfMediaItems.id, jfMediaFiles.itemId))
        .where(and(eq(jfMediaFiles.storageId, storageId), isNull(jfMediaFiles.deletedAt), liveItem))
      return rows.map((row) => toFileRecord(row.file, row.itemType))
    },

    async markFileSeen(storageId, key, seenAt) {
      await db
        .update(jfMediaFiles)
        .set({ updatedAt: seenAt })
        .where(
          and(eq(jfMediaFiles.storageId, storageId), eq(jfMediaFiles.remoteId, key), isNull(jfMediaFiles.deletedAt)),
        )
    },

    async holds(keys) {
      const held: boolean[] = []
      for (const key of keys) {
        const item = await catalog.findItem(key as ItemKey)
        held.push(item ? await isHeld(item) : false)
      }
      return held
    },

    async knows(key) {
      return (await catalog.findItem(key as ItemKey)) !== null
    },

    async find(key) {
      if ('provider' in key && key.provider.startsWith('airmeta-')) {
        return (await itemsByExternalIds(db, key.provider, [key.externalId])).get(key.externalId) ?? null
      }
      return (await catalog.findItem(key as ItemKey))?.id ?? null
    },

    async refreshCard(key: CatalogKey, card) {
      const item = await catalog.findItem(key as ItemKey)
      if (!item) return false
      if (key.type === 'MusicArtist' || key.type === 'MusicAlbum') {
        const now = Date.now()
        const poster = card.details?.posterPath
        const managed = exists(
          db
            .select({ id: mediaItemArtworkChecks.itemId })
            .from(mediaItemArtworkChecks)
            .where(and(eq(mediaItemArtworkChecks.itemId, item.id), isNull(mediaItemArtworkChecks.deletedAt))),
        )
        await db
          .update(jfMediaItems)
          .set({
            refreshedAt: now,
            updatedAt: now,
            ...(poster
              ? {
                  details: sql`case when ${managed} then ${jfMediaItems.details}
            else json_set(${jfMediaItems.details}, '$.posterPath', ${poster}) end`,
                }
              : {}),
          })
          .where(and(eq(jfMediaItems.id, item.id), isNull(jfMediaItems.deletedAt)))
        return true
      }
      await catalog.refreshItem(item.id, card)
      return true
    },

    views: (ids) => itemViews(db, ids),

    itemsByExternalIds: (provider, externalIds) => itemsByExternalIds(db, provider, externalIds),

    externalIdsOf: (itemIds, providers) => externalIdsFor(db, itemIds, providers),

    async addExternalIds(itemId, ids) {
      const now = Date.now()
      for (const id of ids) {
        await db
          .insert(jfMediaItemExternalIds)
          .values({ id: crypto.randomUUID(), itemId, ...id, createdAt: now, updatedAt: now })
          .onConflictDoNothing()
      }
    },

    async itemIdsOf(mediaKeys) {
      const keys = mediaKeys.flatMap((mediaKey) => {
        const key = catalogKeyOf(mediaKey) ?? sourceSongKeyOf(mediaKey)
        if (!key || key.type === 'Season' || key.type === 'Episode') return []
        const named = key
        const audiobook = key.type === 'Book' ? bookKey(mediaKey, 'audiobook') : null
        return [{ mediaKey, key: named }, ...(audiobook?.type === 'AudioBook' ? [{ mediaKey, key: audiobook }] : [])]
      })
      const byProvider = new Map<string, string[]>()
      for (const { key } of keys) {
        byProvider.set(key.provider, [...(byProvider.get(key.provider) ?? []), key.externalId])
      }
      const found = new Map<string, Map<string, string>>()
      for (const [provider, externalIds] of byProvider)
        found.set(provider, await itemsByExternalIds(db, provider, externalIds))
      const series = new Map<string, string>()
      const ids = new Map<string, string[]>()
      for (const { mediaKey, key } of keys) {
        const itemId = found.get(key.provider)?.get(key.externalId)
        if (!itemId) continue
        if (key.type === 'Series') series.set(itemId, mediaKey)
        else ids.set(mediaKey, [...(ids.get(mediaKey) ?? []), itemId])
      }
      for (const chunk of chunks([...series.keys()])) {
        const seasons = await db
          .select({ id: jfMediaItems.id, parentId: jfMediaItems.parentId })
          .from(jfMediaItems)
          .where(and(inArray(jfMediaItems.parentId, chunk), eq(jfMediaItems.type, 'Season'), liveItem))
        for (const season of seasons) {
          const mediaKey = season.parentId ? series.get(season.parentId) : undefined
          if (mediaKey) ids.set(mediaKey, [...(ids.get(mediaKey) ?? []), season.id])
        }
      }
      return ids
    },

    async holdsItems(ids) {
      const held: boolean[] = []
      for (const id of ids) held.push(await isHeld({ id }))
      return held
    },
  }
}

async function itemViews(db: Db, ids: readonly string[]): Promise<Map<string, CatalogItemView>> {
  const items = await itemsById(db, ids)
  const parentIds = [...items.values()].flatMap((item) =>
    (item.type === 'Season' || item.type === 'Audio') && item.parentId ? [item.parentId] : [],
  )
  const parents = await itemsById(db, parentIds)
  const externalIds = await externalIdsOf(db, [...items.keys(), ...parentIds])
  const views = new Map<string, CatalogItemView>()
  for (const item of items.values()) {
    const parent = item.parentId ? parents.get(item.parentId) : undefined
    const show = item.type === 'Season' ? parent : undefined
    const top = show ?? item
    const details = item.details ?? {}
    const poster = details.posterPath ?? parent?.details?.posterPath ?? null
    views.set(item.id, {
      id: item.id,
      type: item.type as CatalogItemType,
      mediaKey: mediaKeyOfIds(top.type as CatalogItemType, externalIds.get(top.id) ?? []),
      seasonNumber: item.type === 'Season' ? item.indexNumber : null,
      title: top.title,
      year: item.year !== null ? String(item.year) : top.year !== null ? String(top.year) : null,
      imageUrl: poster ? imageUrl(poster) : null,
      creators: details.creators ?? parent?.details?.creators ?? [],
    })
  }
  return views
}

async function itemsById(db: Db, ids: readonly string[]): Promise<Map<string, MediaItemRow>> {
  const found = new Map<string, MediaItemRow>()
  for (const chunk of chunks([...new Set(ids)])) {
    const rows = await db.select().from(jfMediaItems).where(inArray(jfMediaItems.id, chunk))
    for (const row of rows) found.set(row.id, row)
  }
  return found
}

async function externalIdsOf(db: Db, itemIds: readonly string[]): Promise<Map<string, ExternalId[]>> {
  return externalIdsFor(db, itemIds)
}

async function externalIdsFor(
  db: Db,
  itemIds: readonly string[],
  providers?: readonly string[],
): Promise<Map<string, ExternalId[]>> {
  const found = new Map<string, ExternalId[]>()
  if (providers && providers.length === 0) return found
  for (const chunk of chunks([...new Set(itemIds)])) {
    const rows = await db
      .select({
        itemId: jfMediaItemExternalIds.itemId,
        provider: jfMediaItemExternalIds.provider,
        externalId: jfMediaItemExternalIds.externalId,
      })
      .from(jfMediaItemExternalIds)
      .where(
        and(
          inArray(jfMediaItemExternalIds.itemId, chunk),
          isNull(jfMediaItemExternalIds.deletedAt),
          providers ? inArray(jfMediaItemExternalIds.provider, [...providers]) : undefined,
        ),
      )
    for (const row of rows)
      found.set(row.itemId, [...(found.get(row.itemId) ?? []), { provider: row.provider, externalId: row.externalId }])
  }
  return found
}

function imageUrl(path: string): string {
  return /^https?:\/\//.test(path) ? path : `https://image.tmdb.org/t/p/w342${path.startsWith('/') ? path : `/${path}`}`
}

export function toFileRecord(row: typeof jfMediaFiles.$inferSelect, itemType: MediaItemRow['type']): LibraryFileRecord {
  return {
    id: row.id,
    itemId: row.itemId,
    itemType,
    storageId: row.storageId,
    key: row.remoteId,
    path: row.remotePath,
    name: row.fileName,
    sizeBytes: row.size,
    container: row.container,
    mediaInfo: (row.mediaInfo as FileMediaInfo | null) ?? null,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

export function cardOf(item: Pick<MediaItemRow, 'details'>) {
  const details = item.details ?? {}
  return {
    originalTitle: details.originalTitle ?? null,
    overview: details.overview ?? null,
    genres: details.genres ?? [],
    creators: details.creators ?? [],
    posterPath: details.posterPath ?? null,
    backdropPath: details.backdropPath ?? null,
    stillPath: details.stillPath ?? null,
  }
}
