import {
  type ArchivedFile,
  type MediaFilePlacement,
  placeArchivedFile,
  readAbsoluteEpisodeName,
} from '@server/kernel/domain/media-file'
import type { AnimeAiring, AnimeSeries, MediaSchedule } from '@server/modules/metadata'
import {
  addonSources,
  enabledAddons,
  findBangumiSubject,
  noteMetadataBusy,
  resolveSourceTarget,
  type SourceTarget,
} from '@server/modules/metadata'
import { parseDownloadResourceType } from '@shared/download-metadata'
import { parseTmdbMediaKey } from '@shared/media-key'
import { releaseSeasons } from '@shared/release-season'
import { AIRING_SERIES_STATUSES, type StorageScanFileCandidate } from '@shared/types/library'
import type { MediaDetails, MediaSeasonDetails } from '@shared/types/metadata'
import type { StorageScanFileMedia } from '@shared/types/storage'
import { type CatalogKey, type ExternalId, episodeKey, movieKey, PROVIDERS, seriesKey } from '../../domain/item-keys'
import { isAnimation, isAnime } from '../../domain/library-title'
import { wholeSeriesTitles } from '../../domain/scan-match'
import { seasonFoldersOf, videoScanPath } from '../../domain/scan-path'
import type { CardDetails, CatalogCard, CatalogNode, FileMediaInfo, FilePlacement, ScanGuess } from '../../ports'
import { type ScannedFile, scanCandidates } from '../scan-candidates'
import { rankScanCandidates } from '../video-scan-candidates'
import type { FileSource, LibraryKind, LibraryKindDeps, ScanMemo } from './kind'

type Deps = LibraryKindDeps

interface TitlePlace {
  kind: 'movie' | 'tv'
  tmdbId: number
  seasonNumber: number | null
  episodeNumber: number | null
}

export const videoLibraryKind: LibraryKind = {
  id: 'video',

  owns({ mediaKey, category }) {
    const type = parseDownloadResourceType(category)
    return parseTmdbMediaKey(mediaKey) !== null && (type === 'movie' || type === 'tv' || type === null)
  },

  async locate(deps, source) {
    if (source.from === 'match') {
      const { match } = source
      if (match.kind !== 'movie' && match.kind !== 'tv') return null
      return placeTitle(
        deps,
        {
          kind: match.kind,
          tmdbId: match.tmdbId,
          seasonNumber: match.kind === 'tv' ? match.seasonNumber : null,
          episodeNumber: match.kind === 'tv' ? match.episodeNumber : null,
        },
        source.memo,
      )
    }
    if (source.from === 'scan') {
      const place = await identifyScannedFile(deps, source)
      if (!place) return null
      return { ...(await placeTitle(deps, place, source.memo)), mediaInfo: scannedMediaInfo(source.media) }
    }
    const { file } = source
    if (!this.owns(file)) return null
    const placed = placeArchivedFile(file)
    if (!placed) return null
    const tmdb = await resolveSourceTarget(deps, 'tmdb')
    const placement = { ...placed, ...(await absoluteEpisodePlacement(deps, tmdb, placed, file)) }
    const title = await placeTitle(deps, {
      kind: placement.mediaType === 'movie' ? 'movie' : 'tv',
      tmdbId: placement.tmdbId,
      seasonNumber: placement.seasonNumber,
      episodeNumber: placement.episodeNumber,
    })
    return { ...title, mediaInfo: { quality: placement.quality } }
  },

  itemKey(mediaKey) {
    const media = parseTmdbMediaKey(mediaKey)
    if (!media) return null
    return media.kind === 'movie' ? movieKey(media.tmdbId) : seriesKey(media.tmdbId)
  },

  async itemOf(deps, mediaKey) {
    const media = parseTmdbMediaKey(mediaKey)
    if (!media) throw new Error(`Not a film or series key: ${mediaKey}`)
    const placement = await placeTitle(deps, { ...media, seasonNumber: null, episodeNumber: null })
    return (await deps.libraryCatalog.describe(placement)).at(-1) as string
  },

  async refresh(deps, item) {
    const source = await resolveSourceTarget(deps, 'tmdb')
    const { key } = item
    if (key.type === 'Movie') {
      const tmdbId = Number(key.externalId)
      const { card, externalIds } = await readTitle(deps, source, 'movie', tmdbId)
      const movieCard = card.details.releases ? card : withReleases(card, await readReleases(deps, source, tmdbId))
      await deps.libraryCatalog.refreshCard(key, { ...movieCard, externalIds })
      return
    }
    if (key.type === 'Series') {
      const tmdbId = Number(key.externalId)
      const { card, externalIds } = await readTitle(deps, source, 'tv', tmdbId)
      await recordEpisodes(deps, source, tmdbId, new Date())
      await deps.libraryCatalog.refreshCard(key, { ...card, externalIds })
      return
    }
    if (key.type === 'Episode') {
      const tmdbId = Number(key.series.externalId)
      const season = await deps.mediaProvider.season(source, tmdbId, key.seasonNumber)
      const { card } = episodeNode(season, key.episodeNumber)
      await deps.libraryCatalog.refreshCard(key, card ?? {})
    }
  },
}

export function seasonKey(tmdbId: number, seasonNumber: number): CatalogKey {
  return { type: 'Season', series: { provider: PROVIDERS.tmdbTv, externalId: String(tmdbId) }, seasonNumber }
}

export async function describeSeason(
  deps: Deps,
  tmdbId: number,
  seasonNumber: number,
  season: MediaSeasonDetails,
): Promise<string> {
  const title = await placeTitle(deps, { kind: 'tv', tmdbId, seasonNumber, episodeNumber: null })
  const episodes = season.episodes.map(
    (episode): CatalogNode => ({
      key: episodeKey(tmdbId, seasonNumber, episode.episodeNumber),
      indexNumber: episode.episodeNumber,
      parentIndexNumber: seasonNumber,
      card: episodeCard(season, episode.episodeNumber),
    }),
  )
  const [first, ...rest] = episodes
  if (first) await deps.libraryCatalog.describe({ ...title, items: [...title.items, first], siblings: rest })
  return (await deps.libraryCatalog.describe(title)).at(-1) as string
}

async function placeTitle(deps: Deps, place: TitlePlace, memo?: ScanMemo): Promise<FilePlacement> {
  const source = await resolveTmdbSource(deps, memo)
  if (place.kind === 'movie') {
    const key = movieKey(place.tmdbId)
    if (await deps.libraryCatalog.knows(key)) return { collection: 'movies', items: [{ key }] }
    const read = await readTitle(deps, source, 'movie', place.tmdbId)
    if (read.card.details?.releases) return { collection: 'movies', items: [{ key, ...read, fresh: true }] }
    const releases = await readReleases(deps, source, place.tmdbId).catch(() => null)
    return {
      collection: 'movies',
      items: [{ key, ...read, card: withReleases(read.card, releases ?? undefined), fresh: releases !== null }],
    }
  }
  const series = seriesKey(place.tmdbId)
  const items: CatalogNode[] = [
    (await knowsCatalogKey(deps, series, `series:${place.tmdbId}`, memo))
      ? { key: series }
      : { key: series, ...(await readTitle(deps, source, 'tv', place.tmdbId)), fresh: false },
  ]
  if (place.seasonNumber === null) return { collection: 'tvshows', items }
  const seasonNumber = place.seasonNumber
  const seasonCacheKey = `${place.tmdbId}:${seasonNumber}`
  let season: Promise<MediaSeasonDetails | null> | null = null
  const readSeason = () => {
    if (memo) {
      memo.seasons ??= new Map()
      const cached = memo.seasons.get(seasonCacheKey)
      if (cached) return cached
      const fetched = deps.mediaProvider.season(source, place.tmdbId, seasonNumber).catch(() => null)
      memo.seasons.set(seasonCacheKey, fetched)
      return fetched
    }
    season ??= deps.mediaProvider.season(source, place.tmdbId, seasonNumber).catch(() => null)
    return season
  }
  const seasonItem: CatalogKey = {
    type: 'Season',
    series: { provider: PROVIDERS.tmdbTv, externalId: String(place.tmdbId) },
    seasonNumber,
  }
  items.push(
    (await knowsCatalogKey(deps, seasonItem, `season:${seasonCacheKey}`, memo))
      ? { key: seasonItem, indexNumber: seasonNumber }
      : { key: seasonItem, indexNumber: seasonNumber, ...seasonNode(await readSeason(), seasonNumber) },
  )
  if (place.episodeNumber === null) return { collection: 'tvshows', items }
  const episodeNumber = place.episodeNumber
  const episode = episodeKey(place.tmdbId, seasonNumber, episodeNumber)
  const numbers = { indexNumber: episodeNumber, parentIndexNumber: seasonNumber }
  items.push(
    (await deps.libraryCatalog.knows(episode))
      ? { key: episode, ...numbers }
      : { key: episode, ...numbers, ...episodeNode(await readSeason(), episodeNumber) },
  )
  return { collection: 'tvshows', items }
}

async function readReleases(deps: Deps, source: SourceTarget, tmdbId: number): Promise<CardReleases> {
  const today = new Date().toISOString().slice(0, 10)
  return (await deps.mediaProvider.schedule(source, 'movie', tmdbId, { from: today, to: today })).releases
}

function resolveTmdbSource(deps: Deps, memo?: ScanMemo): Promise<SourceTarget> {
  if (!memo) return resolveSourceTarget(deps, 'tmdb')
  if (!memo.tmdbSource) {
    memo.tmdbSource = resolveSourceTarget(deps, 'tmdb').catch((error) => {
      memo.tmdbSource = undefined
      throw error
    })
  }
  return memo.tmdbSource
}

async function knowsCatalogKey(deps: Deps, key: CatalogKey, cacheKey: string, memo?: ScanMemo): Promise<boolean> {
  if (memo?.knownCatalogKeys?.has(cacheKey)) return true
  const known = await deps.libraryCatalog.knows(key)
  if (known && memo) {
    memo.knownCatalogKeys ??= new Set()
    memo.knownCatalogKeys.add(cacheKey)
  }
  return known
}

type CardReleases = NonNullable<CardDetails['releases']>
type DetailedCard = CatalogCard & { details: CardDetails }

function withReleases(card: DetailedCard, releases: CardReleases | undefined): DetailedCard {
  return releases ? { ...card, details: { ...card.details, releases } } : card
}

async function readTitle(
  deps: Deps,
  source: SourceTarget,
  kind: 'movie' | 'tv',
  tmdbId: number,
): Promise<{ card: DetailedCard; externalIds: ExternalId[] }> {
  const details = await deps.mediaProvider.details(source, kind, tmdbId, 'US')
  const facts = kind === 'movie' ? await deps.mediaProvider.titleFacts(source, kind, tmdbId) : null
  const chineseTitle = await readKeptChineseTitle(deps, details)
  const base = { ...titleCard(details), ...(facts?.collectionId ? { tmdbCollectionId: facts.collectionId } : {}) }
  const card = chineseTitle === undefined ? base : { ...base, details: { ...base.details, chineseTitle } }
  return {
    card: withReleases(card, facts?.releases),
    externalIds: details.ids.imdb ? [{ provider: PROVIDERS.imdb, externalId: details.ids.imdb }] : [],
  }
}

async function readKeptChineseTitle(deps: Deps, details: MediaDetails): Promise<string | null | undefined> {
  if (!isAnime(details)) return undefined
  try {
    const { bangumi } = await enabledAddons(deps)
    if (!bangumi) return undefined
    const subject = await findBangumiSubject(deps, bangumi, {
      originalTitle: details.originalTitle,
      releaseYear: details.releaseYear,
    })
    if (!subject) return null
    const name = subject.nameCn?.trim()
    return name ? name : undefined
  } catch {
    return undefined
  }
}

function titleCard(details: MediaDetails): DetailedCard {
  const year = Number(details.releaseYear)
  return {
    title: details.title,
    ...(year > 0 ? { year } : {}),
    ...(details.kind === 'tv' ? { status: seriesStatus(details.status) } : {}),
    ...(details.rating !== null ? { communityRating: details.rating } : {}),
    ...(details.kind === 'movie' ? runtimeOf(details.runtime) : {}),
    ...(details.kind === 'movie' && details.releaseInfo?.releaseDate
      ? { premiereDate: details.releaseInfo.releaseDate.slice(0, 10) }
      : {}),
    details: {
      originalTitle: details.originalTitle,
      overview: details.overview,
      genres: details.genres,
      ...(details.posterUrl ? { posterPath: details.posterUrl } : {}),
      ...(details.backdropUrl ? { backdropPath: details.backdropUrl } : {}),
      ...(details.logoUrl ? { logoPath: details.logoUrl } : {}),
    },
  }
}

const TICKS_PER_MINUTE = 60 * 10_000_000

function runtimeOf(runtime: string | null): Pick<CatalogCard, 'runtimeTicks'> {
  const hours = Number(/(\d+)h/u.exec(runtime ?? '')?.[1] ?? 0)
  const minutes = hours * 60 + Number(/(\d+)m/u.exec(runtime ?? '')?.[1] ?? 0)
  return minutes > 0 ? { runtimeTicks: minutes * TICKS_PER_MINUTE } : {}
}

function seriesStatus(status: string | null): CatalogCard['status'] {
  if (status !== null && AIRING_SERIES_STATUSES.includes(status)) return 'Continuing'
  return status === 'Planned' ? 'Unreleased' : 'Ended'
}

function seasonNode(season: MediaSeasonDetails | null, seasonNumber: number): Pick<CatalogNode, 'card' | 'fresh'> {
  return { card: seasonCard(season, seasonNumber), fresh: season !== null }
}

function episodeNode(season: MediaSeasonDetails | null, episodeNumber: number): Pick<CatalogNode, 'card' | 'fresh'> {
  const found = season?.episodes.some((candidate) => candidate.episodeNumber === episodeNumber) ?? false
  return { card: episodeCard(season, episodeNumber), fresh: found }
}

function seasonCard(season: MediaSeasonDetails | null, seasonNumber: number): CatalogCard {
  if (!season) return { title: seasonNumber === 0 ? 'Specials' : `Season ${seasonNumber}` }
  return {
    title: season.title,
    ...(season.airDate ? { premiereDate: season.airDate, year: Number(season.airDate.slice(0, 4)) } : {}),
    details: { overview: season.overview, ...(season.posterUrl ? { posterPath: season.posterUrl } : {}) },
  }
}

function episodeCard(season: MediaSeasonDetails | null, episodeNumber: number): CatalogCard {
  const episode = season?.episodes.find((candidate) => candidate.episodeNumber === episodeNumber)
  if (!episode) return { title: `Episode ${episodeNumber}` }
  return {
    title: episode.title,
    ...(episode.airDate ? { premiereDate: episode.airDate, year: Number(episode.airDate.slice(0, 4)) } : {}),
    ...(episode.rating !== null ? { communityRating: episode.rating } : {}),
    ...runtimeOf(episode.runtime),
    details: { overview: episode.overview, ...(episode.stillUrl ? { stillPath: episode.stillUrl } : {}) },
  }
}

async function identifyScannedFile(
  deps: Deps,
  source: Extract<FileSource, { from: 'scan' }>,
): Promise<TitlePlace | null> {
  const { collectionType, path } = source
  if (collectionType !== 'movies' && collectionType !== 'tvshows') return null
  const guess = deps.scannedFiles.read(collectionType, path, source.root, source.directories)
  if (!guess?.title.trim()) return null
  if (guess.seasonNumber !== null || guess.episodeNumber === null) {
    const found = await scanSeriesCandidates(deps, { collectionType, path, guess }, source.memo)
    return placeBest(guess, found)
  }
  const filmGuess = deps.scannedFiles.read('movies', path, source.root, source.directories)
  const filmFound = filmGuess?.title.trim()
    ? await scanCandidates(deps, { collectionType: 'movies', path, guess: filmGuess }, source.memo)
    : []
  const fallback = filmGuess ? placeBest(filmGuess, filmFound) : null
  if (fallback?.kind === 'movie') return fallback
  return (await placeNumberedEpisode(deps, source, guess)) ?? fallback
}

function placeBest(
  guess: { seasonNumber: number | null; episodeNumber: number | null },
  found: readonly StorageScanFileCandidate[],
): TitlePlace | null {
  const candidate = found.find((each) => each.best)
  const best = candidate?.kind === 'video' ? candidate.media : null
  if (!best || (best.kind !== 'movie' && best.kind !== 'tv')) return null
  if (best.kind === 'movie') return { kind: 'movie', tmdbId: best.id, seasonNumber: null, episodeNumber: null }
  return { kind: 'tv', tmdbId: best.id, seasonNumber: guess.seasonNumber, episodeNumber: guess.episodeNumber }
}

type VideoCandidate = Extract<StorageScanFileCandidate, { kind: 'video' }>

async function scanSeriesCandidates(
  deps: Deps,
  file: ScannedFile,
  memo: ScanMemo | undefined,
): Promise<StorageScanFileCandidate[]> {
  const found = await scanCandidates(deps, file, memo)
  if (file.collectionType !== 'tvshows' || found.some((candidate) => candidate.best)) return found
  const anime = found.filter(
    (candidate): candidate is VideoCandidate =>
      candidate.kind === 'video' && candidate.media.kind === 'tv' && isAnimation(candidate.media.genres),
  )
  if (anime.length === 0) return found
  const media = found.flatMap((candidate) => (candidate.kind === 'video' ? [candidate.media] : []))
  const anizip = await anizipTitles(deps, anime, memo)
  const ranked = anizip.size > 0 ? rankScanCandidates(file.guess, file.collectionType, media, anizip) : found
  if (ranked.some((candidate) => candidate.best)) return ranked
  const romaji = await romajiTitlesOf(deps, anime, memo)
  if (romaji.size === 0) return ranked
  return rankScanCandidates(file.guess, file.collectionType, media, mergeTitles(anizip, romaji))
}

async function anizipTitles(
  deps: Deps,
  anime: readonly VideoCandidate[],
  memo: ScanMemo | undefined,
): Promise<Map<number, string[]>> {
  const baseUrl = (await addonSources(deps, 'anizip'))?.anizip
  if (!baseUrl) return new Map()
  const reads = await Promise.all(
    anime.map(async (candidate) => {
      const series = await animeSeries(deps, baseUrl, candidate.media.id, memo)
      return [candidate.media.id, series?.titles ?? []] as const
    }),
  )
  return new Map(reads.filter(([, names]) => names.length > 0))
}

async function romajiTitlesOf(
  deps: Deps,
  anime: readonly VideoCandidate[],
  memo: ScanMemo | undefined,
): Promise<Map<number, string[]>> {
  if (!deps.mediaProvider.romajiTitles) return new Map()
  const source = await resolveSourceTarget(deps, 'tmdb')
  const reads = await Promise.all(
    anime.map(async (candidate) => {
      const titles = await romajiSeriesTitles(deps, source, candidate.media.id, memo)
      return [candidate.media.id, wholeSeriesTitles(titles)] as const
    }),
  )
  return new Map(reads.filter(([, names]) => names.length > 0))
}

function romajiSeriesTitles(
  deps: Deps,
  source: SourceTarget,
  tmdbId: number,
  memo: ScanMemo | undefined,
): Promise<string[]> {
  const read = () => deps.mediaProvider.romajiTitles?.(source, tmdbId) ?? Promise.resolve([])
  if (!memo) return read()
  memo.romajiTitles ??= new Map()
  const known = memo.romajiTitles.get(tmdbId)
  if (known) return known
  const titles = read()
  memo.romajiTitles.set(tmdbId, titles)
  return titles
}

function mergeTitles(...maps: ReadonlyArray<ReadonlyMap<number, readonly string[]>>): Map<number, string[]> {
  const merged = new Map<number, string[]>()
  for (const map of maps) {
    for (const [id, names] of map) {
      merged.set(id, [...new Set([...(merged.get(id) ?? []), ...names])])
    }
  }
  return merged
}

async function placeNumberedEpisode(
  deps: Deps,
  source: Extract<FileSource, { from: 'scan' }>,
  guess: ScanGuess,
): Promise<TitlePlace | null> {
  const absolute = guess.episodeNumber
  if (absolute === null) return null
  const { collectionType, path } = source
  const memo: ScanMemo = source.memo ?? new Map()
  const found = await scanSeriesCandidates(deps, { collectionType, path, guess }, memo)
  const series = found.filter((candidate): candidate is VideoCandidate => matchedNumberedSeries(candidate, guess))
  if (series.length === 0) return null
  const baseUrl = (await addonSources(deps, 'anizip'))?.anizip
  if (!baseUrl) return null
  const seasonFolders = seasonFoldersOf(videoScanPath(path, source.root, source.directories))
  let tmdb: SourceTarget | null = null
  for (const candidate of series) {
    const tmdbId = candidate.media.id
    const airings = await animeAirings(deps, baseUrl, tmdbId, memo)
    const airing = airings?.get(absolute)
    if (!airing) continue
    tmdb ??= await resolveSourceTarget(deps, 'tmdb')
    const episode = await episodeAiredOn(deps, tmdb, tmdbId, airing)
    if (!episode) continue
    if (!seasonAllowed(seasonFolders, episode.seasonNumber)) continue
    return { kind: 'tv', tmdbId, seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber }
  }
  return null
}

function seasonAllowed(seasonFolders: ReadonlyArray<readonly number[] | null>, seasonNumber: number): boolean {
  return seasonFolders.every((allowed) => allowed === null || (allowed.length > 0 && allowed.includes(seasonNumber)))
}

function matchedNumberedSeries(candidate: StorageScanFileCandidate, guess: ScanGuess): candidate is VideoCandidate {
  if (candidate.kind !== 'video' || candidate.media.kind !== 'tv') return false
  if (guess.year !== null) return candidate.reason === 'title_and_year'
  return candidate.reason === 'title' || candidate.reason === 'title_and_year'
}

function animeSeries(
  deps: Deps,
  baseUrl: string,
  tmdbId: number,
  memo: ScanMemo | undefined,
): Promise<AnimeSeries | null> {
  if (!memo) return deps.animeEpisodes.series(baseUrl, tmdbId)
  memo.animeSeries ??= new Map()
  const known = memo.animeSeries.get(tmdbId)
  if (known) return known
  const read = deps.animeEpisodes.series(baseUrl, tmdbId)
  memo.animeSeries.set(tmdbId, read)
  return read
}

function animeAirings(
  deps: Deps,
  baseUrl: string,
  tmdbId: number,
  memo: ScanMemo | undefined,
): Promise<Map<number, AnimeAiring> | null> {
  if (!memo) return deps.animeEpisodes.airings(baseUrl, tmdbId)
  memo.anime ??= new Map()
  const known = memo.anime.get(tmdbId)
  if (known) return known
  const series = memo.animeSeries?.get(tmdbId)
  const read = series ? series.then((found) => found?.airings ?? null) : deps.animeEpisodes.airings(baseUrl, tmdbId)
  memo.anime.set(tmdbId, read)
  return read
}

function scannedMediaInfo(media: StorageScanFileMedia | null): FileMediaInfo | undefined {
  if (!media) return undefined
  const info: FileMediaInfo = {
    ...(media.videoCodec ? { videoCodec: media.videoCodec } : {}),
    ...(media.audioCodec ? { audioCodec: media.audioCodec } : {}),
    ...(media.audioChannels !== null ? { channels: media.audioChannels } : {}),
  }
  return Object.keys(info).length > 0 ? info : undefined
}

async function absoluteEpisodePlacement(
  deps: Deps,
  source: SourceTarget,
  placement: MediaFilePlacement,
  file: Pick<ArchivedFile, 'fileName' | 'objectKey'>,
): Promise<Pick<MediaFilePlacement, 'seasonNumber' | 'episodeNumber'> | null> {
  if (placement.mediaType !== 'series' || placement.episodeNumber !== null) return null
  const absolute = readAbsoluteEpisodeName(file.fileName)
  if (!absolute) return null
  const named = releaseSeasons(absolute.before)
  if (named.length > 0) {
    const [seasonNumber] = named
    if (named.length !== 1 || seasonNumber === undefined) return null
    return { seasonNumber, episodeNumber: absolute.number }
  }
  if (placement.seasonNumber !== null) {
    return { seasonNumber: placement.seasonNumber, episodeNumber: absolute.number }
  }
  const folders = seasonFoldersOf(file.objectKey)
  const baseUrl = (await addonSources(deps, 'anizip'))?.anizip
  if (!baseUrl) return null
  let airing: { date: string; sameDayBefore: number } | null
  try {
    airing = await deps.animeEpisodes.airing(baseUrl, placement.tmdbId, absolute.number)
  } catch (error) {
    if (await noteMetadataBusy(deps, error, Date.now())) return null
    throw error
  }
  const aired = airing ? await episodeAiredOn(deps, source, placement.tmdbId, airing) : null
  if (aired && seasonAllowed(folders, aired.seasonNumber)) return aired
  const folderSeason = firstFolderSeason(folders)
  return aired && folderSeason !== null ? { seasonNumber: folderSeason, episodeNumber: absolute.number } : null
}

function firstFolderSeason(folders: ReadonlyArray<readonly number[] | null>): number | null {
  for (const folder of folders) {
    const season = folder?.[0]
    if (season !== undefined) return season
  }
  return null
}

async function episodeAiredOn(
  deps: Deps,
  source: SourceTarget,
  tmdbId: number,
  airing: AnimeAiring,
): Promise<{ seasonNumber: number; episodeNumber: number } | null> {
  const day = { from: airing.date, to: airing.date }
  const schedule = await deps.mediaProvider.schedule(source, 'tv', tmdbId, day)
  const episode = schedule.episodes
    .filter((candidate) => candidate.date === airing.date)
    .sort((a, b) => a.seasonNumber - b.seasonNumber || a.episodeNumber - b.episodeNumber)[airing.sameDayBefore]
  return episode ? { seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber } : null
}

const EPISODES_BEFORE_DAYS = 31
const EPISODES_AFTER_DAYS = 120
const DAY_MS = 86_400_000

export async function describeNewSeries(
  deps: Deps,
  tmdbId: number,
): Promise<{ itemId: string; recordEpisodes: () => Promise<void> }> {
  const source = await resolveSourceTarget(deps, 'tmdb')
  const read = await readTitle(deps, source, 'tv', tmdbId)
  const ids = await deps.libraryCatalog.describe({
    collection: 'tvshows',
    items: [{ key: seriesKey(tmdbId), ...read, fresh: true }],
  })
  return { itemId: ids.at(-1) as string, recordEpisodes: () => recordEpisodes(deps, source, tmdbId, new Date()) }
}

async function recordEpisodes(deps: Deps, source: SourceTarget, tmdbId: number, now: Date): Promise<void> {
  const day = (offset: number) => new Date(now.getTime() + offset * DAY_MS).toISOString().slice(0, 10)
  const schedule = await deps.mediaProvider.schedule(source, 'tv', tmdbId, {
    from: day(-EPISODES_BEFORE_DAYS),
    to: day(EPISODES_AFTER_DAYS),
  })
  const series = seriesKey(tmdbId)
  const airTimes = await readAirTimes(deps, schedule, now)
  for (const episode of schedule.episodes) {
    const key = episodeKey(tmdbId, episode.seasonNumber, episode.episodeNumber)
    const airTime = airTimes.get(`s${episode.seasonNumber}e${episode.episodeNumber}`)
    const card: CatalogCard = {
      title: episode.episodeTitle ?? `Episode ${episode.episodeNumber}`,
      premiereDate: episode.date,
      details: { seasonFinale: episode.seasonFinale, ...(airTime ? { airTime } : {}) },
    }
    if (await deps.libraryCatalog.refreshCard(key, card)) continue
    await deps.libraryCatalog.describe({
      collection: 'tvshows',
      items: [
        { key: series },
        { key, indexNumber: episode.episodeNumber, parentIndexNumber: episode.seasonNumber, card },
      ],
    })
  }
}

async function readAirTimes(deps: Deps, schedule: MediaSchedule, now: Date): Promise<Map<string, string>> {
  const none = new Map<string, string>()
  const today = now.toISOString().slice(0, 10)
  if (!deps.airTimes || !schedule.externalIds || !schedule.episodes.some((episode) => episode.date >= today)) {
    return none
  }
  const baseUrl = (await addonSources(deps, 'tvmaze'))?.tvmaze
  if (!baseUrl) return none
  try {
    return await deps.airTimes.airTimes(baseUrl, schedule.externalIds)
  } catch (error) {
    if (await noteMetadataBusy(deps, error, Date.now())) return none
    throw error
  }
}
