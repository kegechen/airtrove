import { ResourceConflictError, ResourceNotFoundError } from '@server/kernel/errors'
import { type PageQuery, pageWindow } from '@server/kernel/http'
import { displayPath, libraryRoot } from '@server/modules/storage'
import type { StorageScanFileCandidate, StorageScanFileMatch } from '@shared/types/library'
import { folderOf, stemOf } from '../domain/scan-path'
import type { StorageScanFileRecord } from '../ports'
import { fileStoredObject, type StorageScanDeps } from './files'
import type { ScanMemo } from './kinds/kind'
import { scanCandidates, scanGroupKey } from './scan-candidates'

export interface MatchScanFileOptions {
  matchFolder?: boolean
}

export type MatchedScanFileRecord = StorageScanFileRecord & { matchedCount?: number }

type TvScanFileMatch = Extract<StorageScanFileMatch, { kind: 'tv' }>

const SXX_EXX = /(?:^|[^a-z0-9])s(\d{1,3})\s*[._-]?\s*e(\d{1,4})(?:v\d+)?(?=$|[^0-9])/iu
const ZH_SEASON = /第\s*0*(\d{1,2})\s*季/u
const ZH_EPISODE = /第\s*0*(\d{1,4})\s*[集话話回期]/u
const EXPLICIT_EPISODE =
  /(?:^|[\s._\-[【(（])(?:(?:ep|episode)\s*[._-]?\s*|e)0*(\d{1,4})(?:v\d+)?(?=$|[\s._\-\]】)）])/giu
const BRACKETED_EPISODE =
  /(?:\[\s*0*(\d{1,4})(?:v\d+)?\s*\]|【\s*0*(\d{1,4})(?:v\d+)?\s*】|\s-\s0*(\d{1,4})(?:v\d+)?(?=\s*(?:[[【(（]|$)))/gu
const COMMON_RESOLUTION_NUMBERS = new Set([480, 576, 720, 1080, 1440, 2160, 4320])

export async function listUnidentifiedFiles(
  deps: StorageScanDeps,
  input: { storageId?: string; page: PageQuery },
): Promise<{ items: StorageScanFileRecord[]; total: number; countsByStorage: Record<string, number> }> {
  const filter = { status: 'unidentified', reason: 'no_match' } as const
  const [page, countsByStorage] = await Promise.all([
    deps.unidentifiedFilesRepo.list({ ...filter, storageId: input.storageId, ...pageWindow(input.page) }),
    deps.unidentifiedFilesRepo.countByStorage(filter),
  ])
  return { ...page, countsByStorage }
}

export async function scanFileCandidates(deps: StorageScanDeps, id: string): Promise<StorageScanFileCandidate[]> {
  const file = await requireUnidentified(deps, id)
  const shelf = await bookShelf(deps, file)
  const guess = shelf ? deps.scannedFiles.read('books', file.path, shelf.root, shelf.directories) : file.guess
  return guess ? scanCandidates(deps, { ...file, guess }) : []
}

export async function matchScanFile(
  deps: StorageScanDeps,
  id: string,
  match: StorageScanFileMatch,
  now = Date.now(),
  options?: MatchScanFileOptions,
): Promise<MatchedScanFileRecord> {
  const file = await requireUnidentified(deps, id)
  const shelf = await bookShelf(deps, file)
  const group = file.collectionType === 'books' && !shelf ? null : scanGroupKey({ ...file, ...shelf })
  const memo: ScanMemo = new Map()
  if (!(await fileMatched(deps, file, match, memo))) {
    throw new ResourceConflictError('The file cannot be filed as that match.')
  }
  if (!(await deps.unidentifiedFilesRepo.resolve(id, { status: 'matched', match, updatedAt: now }))) {
    throw new ResourceConflictError('The file was matched or skipped meanwhile.')
  }
  let matchedCount = 1
  if (group !== null) {
    const folder = await deps.unidentifiedFilesRepo.inFolder({
      storageId: file.storageId,
      collectionType: file.collectionType,
      folder: folderOf(file.path),
    })
    for (const sibling of folder) {
      if (sibling.id === file.id || scanGroupKey({ ...sibling, ...shelf }) !== group) continue
      const filed = await fileMatched(deps, sibling, match, memo, true).catch(() => null)
      const resolved = filed
        ? await deps.unidentifiedFilesRepo
            .resolve(sibling.id, { status: 'matched', match, updatedAt: now })
            .catch(() => false)
        : false
      if (resolved) matchedCount += 1
    }
  } else if (
    (file.collectionType === 'tvshows' || file.collectionType === 'movies') &&
    match.kind === 'tv' &&
    options?.matchFolder
  ) {
    matchedCount += await matchTvFolderSiblings(deps, file, match, memo, now)
  }
  return { ...file, status: 'matched', match, updatedAt: now, ...(matchedCount > 1 ? { matchedCount } : {}) }
}

async function matchTvFolderSiblings(
  deps: StorageScanDeps,
  file: StorageScanFileRecord,
  match: TvScanFileMatch,
  memo: ScanMemo,
  now: number,
): Promise<number> {
  const folder = folderOf(file.path)
  if (!folder || !folderOf(displayPath(file.path))) return 0
  const [tvSiblings, movieSiblings] = await Promise.all([
    deps.unidentifiedFilesRepo.inFolder({ storageId: file.storageId, collectionType: 'tvshows', folder }),
    deps.unidentifiedFilesRepo.inFolder({ storageId: file.storageId, collectionType: 'movies', folder }),
  ])
  const uniqueSiblings = new Map<string, StorageScanFileRecord>()
  for (const sibling of [...tvSiblings, ...movieSiblings]) {
    if (sibling.id !== file.id && !uniqueSiblings.has(sibling.id)) uniqueSiblings.set(sibling.id, sibling)
  }
  const siblings = [...uniqueSiblings.values()].sort((a, b) => a.path.localeCompare(b.path))
  const claimedEpisodes = new Set<string>([`${match.seasonNumber}:${match.episodeNumber}`])
  let matchedSiblings = 0
  for (const sibling of siblings) {
    const siblingMatch = inferBatchEpisodeMatch(sibling, file, match)
    if (!siblingMatch) continue
    const episodeKey = `${siblingMatch.seasonNumber}:${siblingMatch.episodeNumber}`
    if (claimedEpisodes.has(episodeKey)) continue
    const filed = await fileMatched(deps, sibling, siblingMatch, memo, true).catch(() => null)
    const resolved = filed
      ? await deps.unidentifiedFilesRepo
          .resolve(sibling.id, { status: 'matched', match: siblingMatch, updatedAt: now })
          .catch(() => false)
      : false
    if (resolved) {
      claimedEpisodes.add(episodeKey)
      matchedSiblings += 1
    }
  }
  return matchedSiblings
}

function inferBatchEpisodeMatch(
  sibling: StorageScanFileRecord,
  anchorFile: StorageScanFileRecord,
  anchorMatch: TvScanFileMatch,
): TvScanFileMatch | null {
  const fallback = parseFallbackSeasonEpisode(sibling.name)
  const episodeNumber = isValidEpisode(sibling.guess.episodeNumber)
    ? sibling.guess.episodeNumber
    : (fallback?.episodeNumber ?? null)
  if (!isValidEpisode(episodeNumber)) return null

  const detectedSeason = isValidSeason(sibling.guess.seasonNumber)
    ? sibling.guess.seasonNumber
    : (fallback?.seasonNumber ?? null)
  const anchorDetectedSeason = isValidSeason(anchorFile.guess.seasonNumber)
    ? anchorFile.guess.seasonNumber
    : (parseFallbackSeasonEpisode(anchorFile.name)?.seasonNumber ?? null)
  const seasonNumber =
    detectedSeason !== null && detectedSeason !== anchorDetectedSeason ? detectedSeason : anchorMatch.seasonNumber

  return { kind: 'tv', tmdbId: anchorMatch.tmdbId, seasonNumber, episodeNumber }
}

function parseFallbackSeasonEpisode(name: string): { seasonNumber: number | null; episodeNumber: number } | null {
  const stem = stemOf(name)
  const sxxExx = stem.match(SXX_EXX)
  if (sxxExx) {
    const seasonNumber = Number(sxxExx[1])
    const episodeNumber = Number(sxxExx[2])
    if (isValidSeason(seasonNumber) && isValidEpisode(episodeNumber)) return { seasonNumber, episodeNumber }
  }

  const zhSeasonMatch = stem.match(ZH_SEASON)
  const parsedZhSeason = zhSeasonMatch ? Number(zhSeasonMatch[1]) : null
  const seasonNumber = isValidSeason(parsedZhSeason) ? parsedZhSeason : null

  const zhEpisode = stem.match(ZH_EPISODE)
  if (zhEpisode) {
    const episodeNumber = Number(zhEpisode[1])
    if (isValidEpisode(episodeNumber)) return { seasonNumber, episodeNumber }
  }

  for (const hit of stem.matchAll(EXPLICIT_EPISODE)) {
    const episodeNumber = Number(hit[1])
    if (isPlausibleFallbackEpisode(episodeNumber)) return { seasonNumber, episodeNumber }
  }

  for (const hit of stem.matchAll(BRACKETED_EPISODE)) {
    const episodeNumber = Number(hit[1] ?? hit[2] ?? hit[3])
    if (isPlausibleFallbackEpisode(episodeNumber)) return { seasonNumber, episodeNumber }
  }
  return null
}

function isPlausibleFallbackEpisode(value: number): boolean {
  if (!isValidEpisode(value)) return false
  if (value >= 1900 && value <= 2099) return false
  if (COMMON_RESOLUTION_NUMBERS.has(value)) return false
  return true
}

function isValidSeason(value: number | null): value is number {
  return value !== null && Number.isInteger(value) && value >= 0
}

function isValidEpisode(value: number | null): value is number {
  return value !== null && Number.isInteger(value) && value >= 1
}

async function bookShelf(deps: StorageScanDeps, file: StorageScanFileRecord) {
  if (file.collectionType !== 'books') return null
  const storage = await deps.storagesRepo?.getEnabled(file.storageId)
  if (!storage) return null
  return { root: libraryRoot(storage), directories: storage.options.directories }
}

function fileMatched(
  deps: StorageScanDeps,
  file: StorageScanFileRecord,
  match: StorageScanFileMatch,
  memo: ScanMemo,
  sibling = false,
) {
  return fileStoredObject(
    deps,
    { from: 'match', match, path: file.path, sibling, memo },
    { storageId: file.storageId, key: file.objectKey, path: file.path, name: file.name, sizeBytes: file.sizeBytes },
  )
}

export async function skipScanFile(
  deps: StorageScanDeps,
  id: string,
  now = Date.now(),
): Promise<StorageScanFileRecord> {
  const file = await requireUnidentified(deps, id)
  if (!(await deps.unidentifiedFilesRepo.resolve(id, { status: 'skipped', match: null, updatedAt: now }))) {
    throw new ResourceConflictError('The file was matched or skipped meanwhile.')
  }
  return { ...file, status: 'skipped', updatedAt: now }
}

async function requireUnidentified(deps: StorageScanDeps, id: string): Promise<StorageScanFileRecord> {
  const file = await deps.unidentifiedFilesRepo.get(id)
  if (!file) throw new ResourceNotFoundError('File not found.')
  if (file.status !== 'unidentified' || file.reason !== 'no_match')
    throw new ResourceConflictError('The file is no longer awaiting a manual match.')
  return file
}
