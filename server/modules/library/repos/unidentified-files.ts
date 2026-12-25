import { storages, storageUnidentifiedFiles } from '@server/db/schema'
import type { StorageScanFileMatch } from '@shared/types/library'
import type { StorageScanFileMedia } from '@shared/types/storage'
import { and, asc, count, eq, inArray, isNull, lt, ne, sql } from 'drizzle-orm'
import { folderOf } from '../domain/scan-path'
import type { ManualScanMatch, ScanFileFilter, StorageScanFileRecord, UnidentifiedFilesRepo } from '../ports'
import { chunks, type Db } from './jf'

const live = isNull(storageUnidentifiedFiles.deletedAt)

function matchingFiles({ status, reason }: ScanFileFilter) {
  return and(live, eq(storageUnidentifiedFiles.status, status), eq(storageUnidentifiedFiles.reason, reason))
}

const awaitingMatch = matchingFiles({ status: 'unidentified', reason: 'no_match' })

export function createUnidentifiedFilesRepo(db: Db): UnidentifiedFilesRepo {
  const liveStorage = and(
    eq(storages.id, storageUnidentifiedFiles.storageId),
    isNull(storages.deletedAt),
    eq(storages.isEnabled, true),
  )

  return {
    async markListed(storageId, scanId, keys) {
      const matches = new Map<string, ManualScanMatch>()
      for (const batch of chunks(keys)) {
        const listed = and(
          eq(storageUnidentifiedFiles.storageId, storageId),
          inArray(storageUnidentifiedFiles.objectKey, batch),
          live,
        )
        const [, rows] = await db.batch([
          db
            .update(storageUnidentifiedFiles)
            .set({ scanId })
            .where(and(listed, eq(storageUnidentifiedFiles.status, 'unidentified'))),
          db
            .select({
              id: storageUnidentifiedFiles.id,
              key: storageUnidentifiedFiles.objectKey,
              revision: storageUnidentifiedFiles.revision,
              sizeBytes: storageUnidentifiedFiles.sizeBytes,
            })
            .from(storageUnidentifiedFiles)
            .where(and(listed, eq(storageUnidentifiedFiles.status, 'matched'))),
        ])
        for (const { key, ...match } of rows) matches.set(key, match)
      }
      return matches
    },

    async forgetMissing(storageId, scanId, startedAt, now) {
      await db
        .update(storageUnidentifiedFiles)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(storageUnidentifiedFiles.storageId, storageId),
            eq(storageUnidentifiedFiles.status, 'unidentified'),
            ne(storageUnidentifiedFiles.scanId, scanId),
            lt(storageUnidentifiedFiles.createdAt, startedAt),
            lt(storageUnidentifiedFiles.updatedAt, startedAt),
            live,
          ),
        )
    },

    async record(record) {
      const rows = await db
        .insert(storageUnidentifiedFiles)
        .values(toRow(record))
        .onConflictDoUpdate({
          target: [storageUnidentifiedFiles.storageId, storageUnidentifiedFiles.objectKey],
          targetWhere: live,
          set: {
            scanId: record.scanId,
            path: record.path,
            name: record.name,
            sizeBytes: record.sizeBytes,
            revision: record.revision,
            collectionType: record.collectionType,
            reason: record.reason,
            error: record.error,
            guessTitle: record.guess.title,
            guessCreator: record.guess.creator,
            guessYear: record.guess.year,
            guessSeason: record.guess.seasonNumber,
            guessEpisode: record.guess.episodeNumber,
            isGuessed: record.guessed,
            mediaJson: record.media ? JSON.stringify(record.media) : null,
            updatedAt: record.updatedAt,
          },
          setWhere: eq(storageUnidentifiedFiles.status, 'unidentified'),
        })
        .returning({ id: storageUnidentifiedFiles.id })
      return rows.length > 0
    },

    async get(id) {
      const [row] = await db
        .select()
        .from(storageUnidentifiedFiles)
        .where(and(eq(storageUnidentifiedFiles.id, id), live))
        .limit(1)
      return row ? toRecord(row) : null
    },

    async list(input) {
      const where = and(
        matchingFiles(input),
        input.storageId ? eq(storageUnidentifiedFiles.storageId, input.storageId) : undefined,
      )
      const [rows, [{ total } = { total: 0 }]] = await Promise.all([
        db
          .select({ file: storageUnidentifiedFiles })
          .from(storageUnidentifiedFiles)
          .innerJoin(storages, liveStorage)
          .where(where)
          .orderBy(
            ...(input.by === 'attempt'
              ? [asc(storageUnidentifiedFiles.updatedAt), asc(storageUnidentifiedFiles.id)]
              : [asc(storageUnidentifiedFiles.createdAt), asc(storageUnidentifiedFiles.id)]),
          )
          .limit(input.limit)
          .offset(input.offset),
        db.select({ total: count() }).from(storageUnidentifiedFiles).innerJoin(storages, liveStorage).where(where),
      ])
      return { items: rows.map((row) => toRecord(row.file)), total }
    },

    async inFolder(input) {
      const prefix = input.folder ? `${input.folder}/` : null
      const rows = await db
        .select()
        .from(storageUnidentifiedFiles)
        .where(
          and(
            eq(storageUnidentifiedFiles.storageId, input.storageId),
            eq(storageUnidentifiedFiles.collectionType, input.collectionType),
            awaitingMatch,
            prefix
              ? sql`substr(ltrim(${storageUnidentifiedFiles.path}, '/'), 1, length(${prefix})) = ${prefix}`
              : undefined,
          ),
        )
        .orderBy(asc(storageUnidentifiedFiles.path))
      return rows.map(toRecord).filter((record) => folderOf(record.path) === input.folder)
    },

    async countByStorage(filter) {
      const rows = await db
        .select({ storageId: storageUnidentifiedFiles.storageId, total: count() })
        .from(storageUnidentifiedFiles)
        .innerJoin(storages, liveStorage)
        .where(matchingFiles(filter))
        .groupBy(storageUnidentifiedFiles.storageId)
      return Object.fromEntries(rows.map((row) => [row.storageId, row.total]))
    },

    async forget(storageId, objectKey, now, replacedMatchId) {
      await db
        .update(storageUnidentifiedFiles)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(storageUnidentifiedFiles.storageId, storageId),
            eq(storageUnidentifiedFiles.objectKey, objectKey),
            replacedMatchId
              ? and(eq(storageUnidentifiedFiles.status, 'matched'), eq(storageUnidentifiedFiles.id, replacedMatchId))
              : eq(storageUnidentifiedFiles.status, 'unidentified'),
            live,
          ),
        )
    },

    async resolve(id, patch) {
      const rows = await db
        .update(storageUnidentifiedFiles)
        .set({
          status: patch.status,
          ...matchColumns(patch.match),
          updatedAt: patch.updatedAt,
        })
        .where(and(eq(storageUnidentifiedFiles.id, id), awaitingMatch))
        .returning({ id: storageUnidentifiedFiles.id })
      return rows.length > 0
    },
  }
}

function toRow(record: StorageScanFileRecord): typeof storageUnidentifiedFiles.$inferInsert {
  return {
    id: record.id,
    scanId: record.scanId,
    storageId: record.storageId,
    objectKey: record.objectKey,
    path: record.path,
    name: record.name,
    sizeBytes: record.sizeBytes,
    revision: record.revision,
    collectionType: record.collectionType,
    status: record.status,
    reason: record.reason,
    error: record.error,
    guessTitle: record.guess.title,
    guessCreator: record.guess.creator,
    guessYear: record.guess.year,
    guessSeason: record.guess.seasonNumber,
    guessEpisode: record.guess.episodeNumber,
    isGuessed: record.guessed,
    mediaJson: record.media ? JSON.stringify(record.media) : null,
    ...matchColumns(record.match),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

function toRecord(row: typeof storageUnidentifiedFiles.$inferSelect): StorageScanFileRecord {
  return {
    id: row.id,
    scanId: row.scanId,
    storageId: row.storageId,
    objectKey: row.objectKey,
    path: row.path,
    name: row.name,
    sizeBytes: row.sizeBytes,
    revision: row.revision,
    collectionType: row.collectionType,
    status: row.status,
    reason: row.reason,
    error: row.error,
    guess: {
      title: row.guessTitle,
      creator: row.guessCreator,
      year: row.guessYear,
      seasonNumber: row.guessSeason,
      episodeNumber: row.guessEpisode,
    },
    guessed: row.isGuessed,
    media: readMedia(row.mediaJson),
    match: toMatch(row),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  }
}

function readMedia(json: string | null): StorageScanFileMedia | null {
  if (!json) return null
  try {
    return JSON.parse(json) as StorageScanFileMedia
  } catch (error) {
    throw new Error('A stored unidentified file has media that cannot be read.', { cause: error })
  }
}

function matchColumns(match: StorageScanFileMatch | null) {
  return {
    matchKind: match?.kind ?? null,
    matchTmdbId: match?.kind === 'movie' || match?.kind === 'tv' ? match.tmdbId : null,
    matchKey: match?.kind === 'album' || match?.kind === 'book' ? match.mediaKey : null,
    matchSeason: match?.kind === 'tv' ? match.seasonNumber : null,
    matchEpisode: match?.kind === 'tv' ? match.episodeNumber : null,
  }
}

function toMatch(row: typeof storageUnidentifiedFiles.$inferSelect): StorageScanFileMatch | null {
  if (row.matchKind === 'album' || row.matchKind === 'book') {
    return row.matchKey === null ? null : { kind: row.matchKind, mediaKey: row.matchKey }
  }
  if (row.matchKind === null || row.matchTmdbId === null) return null
  if (row.matchKind === 'movie') return { kind: 'movie', tmdbId: row.matchTmdbId }
  return {
    kind: 'tv',
    tmdbId: row.matchTmdbId,
    seasonNumber: row.matchSeason ?? 1,
    episodeNumber: row.matchEpisode ?? 1,
  }
}
