import type { StorageScanCollectionType, StorageScanFileGuess, StorageScanFileMatch } from '@shared/types/library'

export type TvScanFileMatch = Extract<StorageScanFileMatch, { kind: 'tv' }>

export interface BatchEpisodeFile {
  id: string
  storageId: string
  path: string
  name: string
  collectionType: StorageScanCollectionType
  guess: StorageScanFileGuess
}

export interface PlannedTvEpisodeMatch<T extends BatchEpisodeFile = BatchEpisodeFile> {
  file: T
  match: TvScanFileMatch
}

const SXX_EXX = /(?:^|[^a-z0-9])s(\d{1,3})\s*[._-]?\s*e(\d{1,4})(?:v\d+)?(?=$|[^0-9])/iu
const ZH_SEASON = /第\s*0*(\d{1,2})\s*季/u
const ZH_EPISODE = /第\s*0*(\d{1,4})\s*[集话話回期]/u
const EXPLICIT_EPISODE =
  /(?:^|[\s._\-[【(（])(?:(?:ep|episode)\s*[._-]?\s*|e)0*(\d{1,4})(?:v\d+)?(?=$|[\s._\-\]】)）])/giu
const BRACKETED_EPISODE =
  /(?:\[\s*0*(\d{1,4})(?:v\d+)?\s*\]|【\s*0*(\d{1,4})(?:v\d+)?\s*】|\s-\s0*(\d{1,4})(?:v\d+)?(?=\s*(?:[[【(（]|$)))/gu
const COMMON_RESOLUTION_NUMBERS = new Set([480, 576, 720, 1080, 1440, 2160, 4320])

export function isVideoScanCollection(collectionType: StorageScanCollectionType): boolean {
  return collectionType === 'tvshows' || collectionType === 'movies'
}

export function planTvFolderMatches<T extends BatchEpisodeFile>(
  anchorFile: T,
  candidates: readonly T[],
  anchorMatch: TvScanFileMatch,
): PlannedTvEpisodeMatch<T>[] {
  const plan: PlannedTvEpisodeMatch<T>[] = [{ file: anchorFile, match: anchorMatch }]
  if (!isVideoScanCollection(anchorFile.collectionType)) return plan
  const anchorFolder = normalizedFolder(anchorFile.path)
  if (!anchorFolder) return plan

  const uniqueSiblings = new Map<string, T>()
  for (const candidate of candidates) {
    if (
      candidate.id === anchorFile.id ||
      candidate.storageId !== anchorFile.storageId ||
      !isVideoScanCollection(candidate.collectionType) ||
      normalizedFolder(candidate.path) !== anchorFolder ||
      uniqueSiblings.has(candidate.id)
    ) {
      continue
    }
    uniqueSiblings.set(candidate.id, candidate)
  }

  const siblings = [...uniqueSiblings.values()].sort((a, b) => a.path.localeCompare(b.path))
  const claimedEpisodes = new Set<string>([`${anchorMatch.seasonNumber}:${anchorMatch.episodeNumber}`])
  for (const sibling of siblings) {
    const siblingMatch = inferBatchEpisodeMatch(sibling, anchorFile, anchorMatch)
    if (!siblingMatch) continue
    const episodeKey = `${siblingMatch.seasonNumber}:${siblingMatch.episodeNumber}`
    if (claimedEpisodes.has(episodeKey)) continue
    claimedEpisodes.add(episodeKey)
    plan.push({ file: sibling, match: siblingMatch })
  }
  return plan
}

export function inferBatchEpisodeMatch(
  sibling: Pick<BatchEpisodeFile, 'name' | 'guess'>,
  anchorFile: Pick<BatchEpisodeFile, 'name' | 'guess'>,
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
  const stem = stemOfName(name)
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

export function normalizedFolder(path: string): string {
  return path.replaceAll('\\', '/').split('/').filter(Boolean).slice(0, -1).join('/')
}

function stemOfName(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(0, dot) : name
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
