import type { ArtworkCheck, SubtitleSourceCredentials } from '@server/modules/metadata'
import type { StoredFile } from '@server/modules/storage'
import type {
  BookFormat,
  EmbeddedTrack,
  MediaFileMediaType,
  MediaFileQuality,
  MusicLibraryAlbumSort,
  StorageScanCollectionType,
  StorageScanFileGuess,
  StorageScanFileMatch,
  StorageScanFileReason,
  StorageScanFileStatus,
  SubtitleLanguage,
  SubtitleMissingItem,
  TrackLyrics,
} from '@shared/types/library'
import type { BookAuthorRef, CalendarMovieRelease, SubtitleSourceId } from '@shared/types/metadata'
import type { StorageDirectories, StorageScanFileMedia } from '@shared/types/storage'
import type { Guess } from '@tftt/airfin-core'
import type { AlbumTrackItem, AlignedTrackItem } from './domain/album-edition'
import type { CatalogItemType, CatalogKey, ExternalId } from './domain/item-keys'
import type { AlbumTrack } from './domain/music-file'
import type { SubtitleCandidateInfo } from './domain/subtitle-search'

export type LibraryCollection = 'movies' | 'tvshows' | 'music' | 'books'

export interface CardDetails {
  originalTitle?: string
  originalAlbum?: string
  overview?: string
  genres?: string[]
  creators?: string[]
  authorRefs?: BookAuthorRef[]
  posterPath?: string
  backdropPath?: string
  stillPath?: string
  logoPath?: string
  chineseTitle?: string | null
  airTime?: string
  releases?: Array<{ date: string; release: CalendarMovieRelease }>
  seasonFinale?: boolean
}

export interface CatalogCard {
  title: string
  sortTitle?: string
  year?: number
  premiereDate?: string
  status?: 'Continuing' | 'Ended' | 'Unreleased'
  communityRating?: number
  runtimeTicks?: number
  tmdbCollectionId?: number
  details?: CardDetails
}

export interface CatalogNode {
  key: CatalogKey
  card?: CatalogCard
  indexNumber?: number
  parentIndexNumber?: number
  externalIds?: ExternalId[]
  aliases?: ExternalId[]
  fresh?: boolean
}

export interface FileMediaInfo {
  originalAlbum?: string
  durationMs?: number
  bitrate?: number
  audioCodec?: string
  videoCodec?: string
  sampleRate?: number
  channels?: number
  bitDepth?: number
  quality?: MediaFileQuality
  embeddedTracks?: EmbeddedTrack[]
}

export interface FilePlacement {
  collection: LibraryCollection
  items: CatalogNode[]
  siblings?: CatalogNode[]
  mediaInfo?: FileMediaInfo
}

export interface StoredObject {
  storageId: string
  key: string
  path: string
  name: string
  sizeBytes: number
}

export interface LibraryFileRecord extends StoredObject {
  id: string
  itemId: string
  itemType: CatalogItemType
  container: string
  mediaInfo: FileMediaInfo | null
  createdAt: number
  updatedAt: number
}

export type ScanIndexEntry = { id: string; path: string; file?: StoredFile }

export type ScanIndexDuplicate = { path: string; keptId: string; droppedId: string }

export type ScanIndexQuery = { after: string; limit: number } | { ids: string[] } | { paths: string[] }

export interface LibraryCatalog {
  scanIndex?: {
    read(
      storageId: string,
      scope: string,
      query?: ScanIndexQuery,
    ): Promise<{ checkpoint: string; entries: ScanIndexEntry[] } | null>
    stage(storageId: string, scanId: string, entries: readonly ScanIndexEntry[]): Promise<ScanIndexDuplicate[]>
    commit(storageId: string, scanId: string, scope: string, checkpoint: string): Promise<void>
    advance(
      storageId: string,
      scope: string,
      expectedCheckpoint: string,
      checkpoint: string,
      upserts: readonly ScanIndexEntry[],
      removedIds: readonly string[],
    ): Promise<void>
    invalidate(storageId: string): Promise<void>
  }
  file(placement: FilePlacement, object: StoredObject): Promise<LibraryFileRecord & { movedFrom?: string }>
  describe(placement: Omit<FilePlacement, 'mediaInfo'>): Promise<string[]>
  fileSubtitle(object: StoredObject): Promise<void>
  removeFile(fileId: string): Promise<LibraryFileRecord | null>
  getFile(fileId: string): Promise<LibraryFileRecord | null>
  getFileByStorageRemote?(storageId: string, remoteId: string): Promise<LibraryFileRecord | null>
  filesSharingObject(storageIds: readonly string[], key: string): Promise<LibraryFileRecord[]>
  filedPaths(storageId: string, paths: readonly string[]): Promise<Set<string>>
  filesOf(storageId: string): Promise<LibraryFileRecord[]>
  markFileSeen(storageId: string, key: string, seenAt: number): Promise<void>
  backfillAudioRuntimes?(storageId: string, after?: string): Promise<{ updated: number; next?: string }>
  markUnchangedSeen?(
    storageId: string,
    entries: readonly { key: string; revision: string }[],
    seenAt: number | null,
  ): Promise<Set<string>>
  rememberRevisions?(
    storageId: string,
    entries: readonly { key: string; revision: string | null; fileId?: string; updatedAt?: number }[],
  ): Promise<void>
  holds(keys: readonly CatalogKey[]): Promise<boolean[]>
  knows(key: CatalogKey): Promise<boolean>
  find(key: CatalogKey): Promise<string | null>
  refreshCard(key: CatalogKey, card: Partial<CatalogCard> & { externalIds?: ExternalId[] }): Promise<boolean>
  views(ids: readonly string[]): Promise<Map<string, CatalogItemView>>
  itemIdsOf(mediaKeys: readonly string[]): Promise<Map<string, string[]>>
  holdsItems(ids: readonly string[]): Promise<boolean[]>
  itemsByExternalIds(provider: string, externalIds: readonly string[]): Promise<Map<string, string>>
  externalIdsOf(itemIds: readonly string[], providers: readonly string[]): Promise<Map<string, ExternalId[]>>
  addExternalIds(itemId: string, ids: readonly ExternalId[]): Promise<void>
}

export interface CatalogItemView {
  id: string
  type: CatalogItemType
  mediaKey: string | null
  seasonNumber: number | null
  title: string
  year: string | null
  imageUrl: string | null
  creators: string[]
}

export interface LanPlaybackTargetInput {
  storageId: string
  remoteId: string
  remotePath: string
  fileName: string
  sizeBytes: number
}

export interface LanPlaybackResolver {
  resolve(input: LanPlaybackTargetInput): Promise<string | null>
}

export interface MediaFileRecord {
  id: string
  itemId: string
  tmdbId: number
  imdbId: string | null
  mediaType: MediaFileMediaType
  seasonNumber: number | null
  episodeNumber: number | null
  storageId: string
  key: string
  objectKey: string
  fileName: string
  sizeBytes: number
  quality: MediaFileQuality
  createdAt: number
  updatedAt: number
}

export interface MediaFileQuery {
  tmdbId?: number
  mediaType?: MediaFileMediaType
  imdbId?: string
  seasonNumber?: number
  episodeNumber?: number
}

export interface IndexedTitle {
  mediaType: MediaFileMediaType
  tmdbId: number
  addedAt: number
  catalog: {
    title: string
    originalTitle: string | null
    overview: string | null
    year: number | null
    rating: number | null
    genres: string[]
    posterPath: string | null
    backdropPath: string | null
  } | null
}

export interface MediaFilesRepo {
  list(query: MediaFileQuery & { page: number; pageSize: number }): Promise<{ items: MediaFileRecord[]; total: number }>
  get(id: string): Promise<MediaFileRecord | null>
  listByTitles(
    mediaType: MediaFileMediaType,
    tmdbIds: readonly number[],
    seasonNumber?: number,
  ): Promise<MediaFileRecord[]>
  countSeriesEpisodes(
    tmdbIds: readonly number[],
  ): Promise<Array<{ tmdbId: number; seasonNumber: number; episodeCount: number }>>
  listTitles(): Promise<IndexedTitle[]>
}

export interface MusicLibraryAlbumRecord {
  itemId: string
  albumKey: string
  title: string
  artist: string | null
  artistKey: string | null
  artistImageUrl: string | null
  releaseYear: string | null
  coverUrl: string | null
  genres: string[]
  tracks: AlbumTrack[]
}

export type MusicLibraryTrackRow = {
  id: string
  discNumber: number
  trackNumber: number | null
  title: string
  durationMs: number | null
  format: string
  bitDepth: number | null
  sampleRateHz: number | null
  storageId: string
  key: string
  objectKey: string
  fileName: string
  sizeBytes: number
  createdAt: number
} & (
  | { album: MusicLibraryAlbumRecord; songKey: string | null }
  | { album: null; songKey: string; details: CardDetails }
)

export interface DueMusicArtwork {
  itemId: string
  kind: 'artist' | 'album'
  airmetaId: string
  current: string | null
  updatedAt: number
}

export interface MusicLibraryRepo {
  recordArtwork(item: DueMusicArtwork, result: ArtworkCheck, now: number, nextCheckAt: number): Promise<void>
  findAlbum(albumKey: string): Promise<MusicLibraryAlbumRecord | null>
  getFile(id: string): Promise<MusicLibraryTrackRow | null>
  listTracks(albumKey?: string, songKey?: string): Promise<MusicLibraryTrackRow[]>
  pageTracks(input: {
    genreTags?: readonly string[]
    songKeys?: readonly string[]
    limit: number
    offset: number
  }): Promise<{ rows: MusicLibraryTrackRow[]; total: number }>
  pageAlbums(input: {
    genreTags?: readonly string[]
    sort: MusicLibraryAlbumSort
    limit: number
    offset: number
  }): Promise<{ rows: MusicLibraryTrackRow[]; total: number }>
  albumGenres(): Promise<string[]>
  heldAlbumKeys(albumKeys: readonly string[]): Promise<string[]>
  albumTrackItems(albumKey: string): Promise<{ albumItemId: string; items: AlbumTrackItem[] } | null>
  alignAlbumTracks(albumItemId: string, albumId: string, items: readonly AlignedTrackItem[]): Promise<void>
}

export interface BookLibraryBookRecord {
  bookKey: string
  title: string
  authors: string[]
  authorRefs?: BookAuthorRef[]
  firstPublishYear: number | null
  coverUrl: string | null
  subjects: string[]
}

export interface BookLibraryFileRow {
  id: string
  itemId: string
  format: BookFormat
  fileFormat: string
  partNumber: number | null
  title: string
  storageId: string
  key: string
  objectKey: string
  fileName: string
  sizeBytes: number
  createdAt: number
  book: BookLibraryBookRecord
}

export interface BookLibraryRepo {
  listFiles(bookKey?: string): Promise<BookLibraryFileRow[]>
  getFile(id: string): Promise<BookLibraryFileRow | null>
}

export interface LibraryUsage {
  storages: Array<{
    storageId: string
    movie: number
    series: number
    music: number
    book: number
    unidentified: number
  }>
  library: { movies: number; series: number; episodes: number }
}

export type ScannedFileKind = StorageScanCollectionType | 'subtitle' | 'other'
export type ScanGuess = StorageScanFileGuess & Omit<Guess, 'season' | 'episode'>

export interface ScannedFiles {
  classify(path: string, root?: string, directories?: StorageDirectories | null): ScannedFileKind
  read(
    collectionType: StorageScanCollectionType,
    path: string,
    root: string,
    directories?: StorageDirectories | null,
  ): ScanGuess | null
}

export interface LibraryVideoItems {
  usage(): Promise<LibraryUsage>
}

export interface CatalogEntry {
  itemId: string
  type: string
  tmdbId: number | null
  title: string
  episodeTitle: string | null
  seasonNumber: number | null
  episodeNumber: number | null
  year: number | null
  overview: string | null
  rating: number | null
  posterPath: string | null
  backdropPath: string | null
  runtimeTicks: number | null
}

export interface CatalogEntries {
  of(itemIds: readonly string[]): Promise<Map<string, CatalogEntry>>
}

export interface StorageScanFileRecord {
  id: string
  scanId: string
  storageId: string
  objectKey: string
  path: string
  name: string
  revision: string | null
  sizeBytes: number
  collectionType: StorageScanCollectionType
  status: StorageScanFileStatus
  reason: StorageScanFileReason
  error: string | null
  guess: StorageScanFileGuess
  guessed: boolean
  media: StorageScanFileMedia | null
  match: StorageScanFileMatch | null
  createdAt: number
  updatedAt: number
}

export type ManualScanMatch = Pick<StorageScanFileRecord, 'id' | 'revision' | 'sizeBytes'>

export type ScanFileFilter = Pick<StorageScanFileRecord, 'status' | 'reason'>

export interface UnidentifiedFilesRepo {
  markListed(storageId: string, scanId: string, keys: readonly string[]): Promise<Map<string, ManualScanMatch>>
  forgetMissing(storageId: string, scanId: string, startedAt: number, now: number): Promise<void>
  record(record: StorageScanFileRecord): Promise<boolean>
  get(id: string): Promise<StorageScanFileRecord | null>
  list(
    input: ScanFileFilter & {
      storageId?: string
      limit: number
      offset: number
      by?: 'created' | 'attempt'
    },
  ): Promise<{ items: StorageScanFileRecord[]; total: number }>
  countByStorage(filter: ScanFileFilter): Promise<Record<string, number>>
  inFolder(input: {
    storageId: string
    collectionType: StorageScanCollectionType
    folder: string
  }): Promise<StorageScanFileRecord[]>
  forget(storageId: string, objectKey: string, now: number, replacedMatchId?: string): Promise<void>
  resolve(
    id: string,
    patch: { status: 'matched' | 'skipped'; match: StorageScanFileMatch | null; updatedAt: number },
  ): Promise<boolean>
}

export interface MediaSegment {
  type: 'intro' | 'credits' | 'recap' | 'other'
  startTicks: number
  endTicks: number
}

export interface MediaSegmentsGateway {
  forItem(itemId: string): Promise<MediaSegment[]>
}

export interface SubtitleRecord {
  id: string
  storageId: string
  remoteId: string
  fileName: string
  language: string
  displayTitle: string
  codec: string
  isDefault: boolean
  isForced: boolean
}

export interface SubtitlesRepo {
  listForFile(fileId: string): Promise<SubtitleRecord[]>
  get(id: string): Promise<SubtitleRecord | null>
}

export type FetchedSubtitleOrigin = SubtitleSourceId | 'machine'

export interface FetchedSubtitleRecord {
  id: string
  mediaFileId: string
  language: SubtitleLanguage
  bilingual: boolean
  origin: FetchedSubtitleOrigin
  sourceRef: string | null
  releaseName: string | null
  format: 'srt' | 'vtt' | 'ass' | 'ssa'
  content: string
  syncScale: number | null
  syncOffsetMs: number | null
  createdAt: number
}

export interface SubtitleSearchState {
  mediaFileId: string
  status: 'found' | 'missing'
  foundIn: 'fetched' | 'stored' | 'embedded' | null
  attempts: number
  firstSearchedAt: number
  lastSearchedAt: number
  nextSearchAt: number | null
}

export interface SubtitleSearchTarget {
  file: MediaFileRecord
  title: string | null
  originalTitle: string | null
  year: number | null
  runtimeMs: number | null
  state: SubtitleSearchState | null
}

export interface SubtitleCoverageCounts {
  total: number
  withChinese: number
  external: number
  embedded: number
}

export interface FetchedSubtitlesRepo {
  listForFile(mediaFileId: string): Promise<Array<Omit<FetchedSubtitleRecord, 'content'>>>
  get(id: string): Promise<FetchedSubtitleRecord | null>
  add(record: FetchedSubtitleRecord): Promise<void>
  remove(ids: readonly string[]): Promise<void>
  countSince(since: number): Promise<Partial<Record<FetchedSubtitleOrigin, number>>>
  linkToCatalogue(label: (record: Omit<FetchedSubtitleRecord, 'content'>) => string, limit: number): Promise<number>
  listDue(now: number, limit: number): Promise<SubtitleSearchTarget[]>
  saveSearch(state: SubtitleSearchState): Promise<void>
  coverage(): Promise<SubtitleCoverageCounts>
  listMissing(input: { page: number; pageSize: number }): Promise<{
    items: Array<
      Omit<SubtitleMissingItem, 'nextSearchAt' | 'posterUrl'> & {
        posterPath: string | null
        nextSearchAt: number | null
        searched: boolean
      }
    >
    total: number
  }>
  requeueMissing(now: number): Promise<number>
}

export interface BookPlace {
  fileId: string
  location: string
  fraction: number
  chapter: string | null
}

export interface SongAlbum {
  id: string
  provider: string
  externalId: string
  title: string
  artists: string[]
  releaseDate: string | null
  coverUrl: string | null
  discNumber: number | null
  trackNumber: number | null
  refreshedAt: number | null
}

export interface SongSource {
  provider: string
  externalId: string
  mediaKey: string
}

export interface SongRecord {
  originalAlbum?: string
  id: string
  mediaKey: string
  source: SongSource | null
  title: string
  artists: string[]
  album: SongAlbum | null
  coverUrl: string | null
  durationMs: number | null
  held: boolean
  identity: {
    status: 'matched' | 'not_found' | 'pending'
    songKey: string | null
    albumKey: string | null
  }
}

export interface SongInput {
  originalAlbum?: string
  provider: string
  externalId: string
  title: string
  artists: string[]
  coverUrl: string | null
  durationMs: number | null
  album: {
    externalId: string
    title: string
    artists: string[]
    releaseDate: string | null
    coverUrl: string | null
    discNumber: number | null
    trackNumber: number | null
    refreshed: boolean
  } | null
}

export interface SongIdentity {
  songKey: string
  albumKey: string
  album?: { title: string; artists: string[] }
  songAliases?: readonly string[]
}

export interface SongIdentified {
  itemId: string
  mergedFrom: string | null
}

export interface SongsRepo {
  record(songs: readonly SongInput[]): Promise<string[]>
  list(itemIds: readonly string[], via?: string): Promise<SongRecord[]>
  get(itemId: string): Promise<SongRecord | null>
  findByMediaKey(mediaKey: string): Promise<SongRecord | null>
  listFreshAlbums(provider: string, externalIds: readonly string[], since: number): Promise<SongAlbum[]>
  identify(itemId: string, identity: SongIdentity, now: number): Promise<SongIdentified>
  listHeldOnMovedFiles(): Promise<Array<{ itemId: string; songId: string }>>
  listUnheldOf(songIds: readonly string[]): Promise<string[]>
}

export interface TitleCardRecord {
  itemId: string
  kind: 'movie' | 'tv'
  tmdbId: number
  title: string
  year: number | null
  premiereDate: string | null
  communityRating: number | null
  details: CardDetails
  held: boolean
}

export interface DueItem {
  retryArtwork?: boolean
  itemId: string
  key: CatalogKey
  mediaKey: string
  refreshedAt: number | null
}

export interface CalendarItemRecord {
  titleItemId: string
  kind: 'movie' | 'tv'
  tmdbId: number
  title: string
  posterPath: string | null
  genres: string[]
  date: string
  seasonNumber: number | null
  episodeNumber: number | null
  episodeTitle: string | null
  airTime: string | null
  release: CalendarMovieRelease | null
  seasonFinale: boolean
  held: boolean
}

export interface UnreferencedItem {
  itemId: string
  mediaKey: string
  createdAt: number
}

export interface BookCardRecord {
  title: string
  year: number | null
  details: CardDetails
}

export interface ItemCardsRepo {
  titleCards(titles: ReadonlyArray<{ kind: 'movie' | 'tv'; tmdbId: number }>): Promise<Map<string, TitleCardRecord>>
  bookCards(mediaKeys: readonly string[]): Promise<Map<string, BookCardRecord>>
  listDue(
    filter: { before: number; dailyBefore: number; itemIds?: readonly string[] },
    limit: number,
  ): Promise<DueItem[]>
  deferRefresh(itemId: string, refreshedAt: number): Promise<void>
  calendar(input: {
    movieItemIds: readonly string[]
    seriesItemIds: readonly string[]
    from: string
    to: string
  }): Promise<CalendarItemRecord[]>
  listUnreferenced(
    createdBefore: number,
    limit: number,
    after?: Pick<UnreferencedItem, 'itemId' | 'createdAt'> | null,
  ): Promise<UnreferencedItem[]>
  remove(itemIds: readonly string[]): Promise<void>
}

export interface SubtitleQuery {
  kind: 'movie' | 'episode'
  tmdbId: number
  imdbId: string | null
  title: string | null
  originalTitle: string | null
  year: number | null
  seasonNumber: number | null
  episodeNumber: number | null
  fileName: string
}

export interface SubtitleCandidate extends SubtitleCandidateInfo {
  source: SubtitleSourceId
  ref: string
  episodeTag: string | null
}

export interface SubtitleProvider {
  verify(credentials: SubtitleSourceCredentials): Promise<void>
  search(credentials: SubtitleSourceCredentials, query: SubtitleQuery): Promise<SubtitleCandidate[]>
  download(
    credentials: SubtitleSourceCredentials,
    candidate: SubtitleCandidate,
  ): Promise<{ fileName: string; bytes: Uint8Array }>
}

export class SubtitleCredentialsRejectedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SubtitleCredentialsRejectedError'
  }
}

export class SubtitleQuotaError extends Error {
  constructor(
    message: string,
    public readonly resetAt: string | null,
  ) {
    super(message)
    this.name = 'SubtitleQuotaError'
  }
}

export interface SubtitleTranslationConfig {
  baseUrl: string
  apiKey: string
  model: string
}

export interface SubtitleTranslator {
  translate(
    config: SubtitleTranslationConfig,
    lines: readonly string[],
    target: 'zh-Hans' | 'zh-Hant',
  ): Promise<string[]>
}

export type KeptLyrics =
  | { state: 'found'; lyrics: TrackLyrics; checkedAt: number }
  | { state: 'missing' | 'failed'; checkedAt: number; retryAt: number }

export interface TrackLyricsRepo {
  get(fileId: string): Promise<KeptLyrics | null>
  keep(fileId: string, stem: string, kept: KeptLyrics): Promise<void>
  forgetBeside(storageId: string, stems: readonly string[], now: number): Promise<void>
  itemsWithout(itemIds: readonly string[]): Promise<Set<string>>
}

export interface EmbeddedTracksRepo {
  get(fileId: string): Promise<EmbeddedTrack[] | null>
  keep(file: { id: string; updatedAt: number }, tracks: readonly EmbeddedTrack[]): Promise<void>
}

export interface Library {
  libraryCatalog: LibraryCatalog
  libraryVideoItems: LibraryVideoItems
  itemCards: ItemCardsRepo
  scannedFiles: ScannedFiles
  mediaFilesRepo: MediaFilesRepo
  musicLibraryRepo: MusicLibraryRepo
  bookLibraryRepo: BookLibraryRepo
  songsRepo: SongsRepo
  catalogEntries: CatalogEntries
  mediaSegments: MediaSegmentsGateway
  subtitlesRepo: SubtitlesRepo
  fetchedSubtitlesRepo: FetchedSubtitlesRepo
  unidentifiedFilesRepo: UnidentifiedFilesRepo
  trackLyricsRepo: TrackLyricsRepo
  embeddedTracksRepo: EmbeddedTracksRepo
}
