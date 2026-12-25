import type { LibraryKind, MediaKind } from './common'
import type {
  BookAuthorRef,
  BookSearchItem,
  MediaSearchItem,
  MediaSourceConnection,
  MetadataLanguage,
  MusicAlbumSearchItem,
  SubtitleSourceId,
} from './metadata'
import type { StorageScanFileMedia } from './storage'

export const MUSIC_ARTWORK_STATUSES = ['verified', 'missing', 'unavailable'] as const

export interface LibraryAlbum {
  mediaKey: string
  title: string
  artist: string | null
  artistKey: string | null
  releaseYear: string | null
  coverUrl: string | null
  genres: string[]
  trackCount: number
  listedTrackCount: number
  durationMs: number
  formats: string[]
  addedAt: string
}

export interface LibraryArtist {
  artistKey: string | null
  name: string
  albumCount: number
  trackCount: number
  coverUrl: string | null
}

export type LibraryTrack = {
  id: string
  artist: string | null
  artistKey: string | null
  coverUrl: string | null
  discNumber: number
  trackNumber: number | null
  title: string
  durationMs: number | null
  format: string
  bitDepth: number | null
  sampleRateHz: number | null
  sizeBytes: number
  addedAt: string
  streamUrl: string
} & (
  | { albumKey: string; albumTitle: string; songKey: string | null }
  | { albumKey: null; albumTitle: string | null; songKey: string }
)

export const LYRICS_SOURCES = ['sidecar', 'tags', 'netease', 'qqmusic', 'kugou', 'kuwo', 'lrclib'] as const
export type LyricsSource = (typeof LYRICS_SOURCES)[number]

export interface TrackLyrics {
  source: LyricsSource
  synced: boolean
  text: string
  translation?: string
}

export interface LibraryAlbumDetails {
  album: LibraryAlbum
  tracks: LibraryTrack[]
}

export const BOOK_FORMATS = ['ebook', 'audiobook'] as const
export type BookFormat = (typeof BOOK_FORMATS)[number]

export interface BookProgress {
  format: BookFormat
  fileId: string
  location: string
  fraction: number
  chapter: string | null
  updatedAt: string
}

export interface LibraryBook {
  authorRefs?: BookAuthorRef[]
  authorIds?: string[]
  mediaKey: string
  title: string
  authors: string[]
  firstPublishYear: number | null
  coverUrl: string | null
  subjects: string[]
  formats: BookFormat[]
  progress: BookProgress[]
  addedAt: string
}

export interface LibraryBookFile {
  id: string
  format: BookFormat
  fileFormat: string
  partNumber: number | null
  title: string
  fileName: string
  sizeBytes: number
  contentUrl: string
  downloadUrl: string
}

export interface LibraryBookDetails {
  book: LibraryBook
  files: LibraryBookFile[]
}

export type LibraryMediaInput = Pick<MediaSearchItem, 'id' | 'kind'>

export interface ReadingPreview {
  title: string
  coverUrl: string | null
}

export interface LibraryResourceInput {
  mediaKey: string
  kind: LibraryKind
  readingPreview?: ReadingPreview
}

export type LibraryResourceStatus = 'saved' | 'watched'
export type LibraryResourceStateInput = LibraryResourceInput & { status?: LibraryResourceStatus }

export const METADATA_SAMPLE_PROVIDERS = [
  'airmeta',
  'tmdb',
  'omdb',
  'fanart',
  'mdblist',
  'bangumi',
  'tvmaze',
  'anizip',
] as const
export type MetadataSampleProvider = (typeof METADATA_SAMPLE_PROVIDERS)[number]

export type MetadataSample =
  | {
      ok: true
      provider: MetadataSampleProvider
      title: string
      subtitle: string | null
      imageUrl: string | null
      attributionUrl?: string
      imageShape: 'poster' | 'square' | 'logo'
      connection: MediaSourceConnection | null
      language: string | null
      latencyMs: number
    }
  | { ok: false; pending?: true; provider: MetadataSampleProvider; message: string; latencyMs: number }

export interface MemberMetadataPreferences {
  language: MetadataLanguage | null
}

export const AIRING_SERIES_STATUSES: readonly string[] = ['Returning Series', 'In Production', 'Planned', 'Pilot']

export const MEDIA_FILE_MEDIA_TYPES = ['movie', 'series'] as const
export type MediaFileMediaType = (typeof MEDIA_FILE_MEDIA_TYPES)[number]

export interface MediaFileQuality {
  resolution: string
  source: string
}

export interface MediaFile {
  id: string
  tmdbId: number
  imdbId: string | null
  mediaType: MediaFileMediaType
  seasonNumber: number | null
  episodeNumber: number | null
  storageId: string
  objectKey: string
  fileName: string
  sizeBytes: number
  quality: MediaFileQuality
  createdAt: string
}

export const STORAGE_SCAN_COLLECTION_TYPES = ['movies', 'tvshows', 'music', 'books'] as const
export type StorageScanCollectionType = (typeof STORAGE_SCAN_COLLECTION_TYPES)[number]

export const STORAGE_SCAN_STATUSES = ['queued', 'running', 'completed', 'failed', 'cancelled'] as const
export type StorageScanStatus = (typeof STORAGE_SCAN_STATUSES)[number]

export interface StorageScan {
  id: string
  storageId: string
  status: StorageScanStatus
  mode?: 'incremental' | 'full'
  strategy?: 'changes' | 'listing'
  processedCount?: number
  skippedCount?: number
  pendingFolders?: number
  currentFolder?: string
  foldersVisited?: number
  removedCount?: number
  cancelRequested?: boolean
  addedCount: number
  updatedCount: number
  failedCount: number
  unidentifiedCount: number
  lastError: string | null
  createdAt: string
  finishedAt: string | null
}

export const STORAGE_SCAN_FILE_STATUSES = ['unidentified', 'matched', 'skipped'] as const
export const STORAGE_SCAN_FILE_REASONS = ['no_match', 'failed'] as const
export type StorageScanFileReason = (typeof STORAGE_SCAN_FILE_REASONS)[number]
export const STORAGE_SCAN_MATCH_KINDS = ['movie', 'tv', 'album', 'book'] as const
export type StorageScanFileStatus = (typeof STORAGE_SCAN_FILE_STATUSES)[number]

export interface StorageScanFileGuess {
  title: string
  creator: string | null
  year: number | null
  seasonNumber: number | null
  episodeNumber: number | null
}

export type StorageScanFileMatch =
  | { kind: 'movie'; tmdbId: number }
  | { kind: 'tv'; tmdbId: number; seasonNumber: number; episodeNumber: number }
  | { kind: 'album'; mediaKey: string }
  | { kind: 'book'; mediaKey: string }

export type StorageScanFileMatchInput =
  | Exclude<StorageScanFileMatch, { kind: 'tv' }>
  | (Extract<StorageScanFileMatch, { kind: 'tv' }> & { matchFolder?: boolean })

export interface StorageScanFile {
  id: string
  scanId: string
  storageId: string
  path: string
  name: string
  sizeBytes: number
  collectionType: StorageScanCollectionType
  status: StorageScanFileStatus
  reason: 'no_match'
  error: null
  guess: StorageScanFileGuess
  guessed: boolean
  media: StorageScanFileMedia | null
  match: StorageScanFileMatch | null
  matchedCount?: number
  scannedAt: string
}

export const STORAGE_SCAN_CANDIDATE_REASONS = [
  'isbn',
  'title_and_creator',
  'title_and_year',
  'title',
  'year',
  'search',
] as const
export type StorageScanCandidateReason = (typeof STORAGE_SCAN_CANDIDATE_REASONS)[number]

interface ScanCandidateRank {
  reason: StorageScanCandidateReason
  best: boolean
}

export type StorageScanFileCandidate =
  | (ScanCandidateRank & { kind: 'video'; media: MediaSearchItem })
  | (ScanCandidateRank & { kind: 'album'; album: MusicAlbumSearchItem })
  | (ScanCandidateRank & { kind: 'book'; book: BookSearchItem })

export interface StorageAccountInfo {
  name?: string | null
  tier?: string | null
}

export interface StorageUsage {
  storageId: string
  totalBytes: number | null
  usedBytes: number | null
  account?: StorageAccountInfo | null
  byKind: { movie: number; series: number; music: number; book: number; unidentified: number }
}

export interface StorageUsageReport {
  storages: StorageUsage[]
  library: { movies: number; series: number; episodes: number }
}

export const LIBRARY_TITLE_KINDS = ['all', 'movie', 'tv', 'anime'] as const
export type LibraryTitleKind = (typeof LIBRARY_TITLE_KINDS)[number]

export const LIBRARY_TITLE_SORTS = ['added', 'rating', 'title'] as const
export type LibraryTitleSort = (typeof LIBRARY_TITLE_SORTS)[number]
export const LIBRARY_TITLE_ORDER_BY = {
  added: 'addedAt desc',
  rating: 'rating desc,addedAt desc',
  title: 'title asc,addedAt desc',
} as const satisfies Record<LibraryTitleSort, string>
export type LibraryTitleOrderBy = (typeof LIBRARY_TITLE_ORDER_BY)[LibraryTitleSort]
export const LIBRARY_TITLE_ORDERS = Object.values(LIBRARY_TITLE_ORDER_BY) as [
  LibraryTitleOrderBy,
  ...LibraryTitleOrderBy[],
]

export interface LibraryTitle {
  mediaKey: string
  kind: MediaKind
  id: number
  addedAt: string
  anime: boolean
  media: MediaSearchItem | null
}

export interface LibraryTitles {
  items: LibraryTitle[]
  genres: string[]
}

export interface Pagination {
  page: number
  pageSize: number
  totalItems: number
  totalPages: number
}

export interface Paged<T> {
  items: T[]
  pagination: Pagination
}

export type LibraryTitlesPage = Paged<LibraryTitle> & { genres: string[] }

export const MUSIC_LIBRARY_ALBUM_SORTS = ['added', 'title', 'artist'] as const
export type MusicLibraryAlbumSort = (typeof MUSIC_LIBRARY_ALBUM_SORTS)[number]
export const MUSIC_LIBRARY_ALBUM_ORDER_BY = {
  added: 'addedAt desc',
  title: 'title asc',
  artist: 'artist asc,releaseYear asc',
} as const satisfies Record<MusicLibraryAlbumSort, string>
export type MusicLibraryAlbumOrderBy = (typeof MUSIC_LIBRARY_ALBUM_ORDER_BY)[MusicLibraryAlbumSort]
export const MUSIC_LIBRARY_ALBUM_ORDERS = Object.values(MUSIC_LIBRARY_ALBUM_ORDER_BY) as [
  MusicLibraryAlbumOrderBy,
  ...MusicLibraryAlbumOrderBy[],
]
export type LibraryAlbumsPage = Paged<LibraryAlbum> & { genres: string[] }

export interface RecentLibraryTitle extends LibraryTitle {
  newEpisodes: { seasonNumber: number; episodeCount: number } | null
}

export interface RecentLibraryTitles {
  items: RecentLibraryTitle[]
}

export interface PlayAddress {
  url: string
  expiresAt: string
}

export const PLAYER_KINDS = ['web', 'iina', 'vlc', 'infuse'] as const
export type PlayerKind = (typeof PLAYER_KINDS)[number]

export interface PlayerPreferences {
  defaultPlayer: PlayerKind
}

export interface ExternalSubtitle {
  id: string
  language: string
  label: string
  format: string
  isDefault: boolean
  isForced: boolean
  links: { vtt: string }
}

export const EMBEDDED_TRACK_KINDS = ['audio', 'subtitle'] as const
export type EmbeddedTrackKind = (typeof EMBEDDED_TRACK_KINDS)[number]

export interface EmbeddedTrack {
  kind: EmbeddedTrackKind
  index: number
  language: string
  title: string | null
  isDefault: boolean
  isForced: boolean
}

export const SUBTITLE_LANGUAGES = ['zh-Hans', 'zh-Hant', 'en'] as const
export const SUBTITLE_ORIGINS = ['assrt', 'opensubtitles', 'machine'] as const
export const SUBTITLE_FORMATS = ['srt', 'vtt', 'ass', 'ssa'] as const
export type SubtitleFormat = (typeof SUBTITLE_FORMATS)[number]
export const SUBTITLE_SEARCH_STATUSES = ['found', 'missing'] as const
export const SUBTITLE_FOUND_IN = ['fetched', 'stored', 'embedded'] as const
export type SubtitleLanguage = (typeof SUBTITLE_LANGUAGES)[number]

export const SUBTITLE_RETRY_INTERVALS = ['daily', 'weekly'] as const
export type SubtitleRetryInterval = (typeof SUBTITLE_RETRY_INTERVALS)[number]

export const SUBTITLE_RETRY_DAYS = [7, 30, 90, 0] as const
export type SubtitleRetryDays = (typeof SUBTITLE_RETRY_DAYS)[number]

export interface SubtitlePreferences {
  primaryLanguage: 'zh-Hans' | 'zh-Hant'
  fallbackLanguage: 'zh-Hans' | 'zh-Hant' | null
  extraLanguage: 'en' | null
  preferBilingual: boolean
  embeddedCounts: boolean
  retryInterval: SubtitleRetryInterval
  retryDays: SubtitleRetryDays
  autoSync: boolean
  translation: {
    enabled: boolean
    baseUrl: string | null
    model: string
    keyHint: string | null
  }
}

export interface SubtitlePreferencesPatch {
  primaryLanguage?: SubtitlePreferences['primaryLanguage']
  fallbackLanguage?: SubtitlePreferences['fallbackLanguage']
  extraLanguage?: SubtitlePreferences['extraLanguage']
  preferBilingual?: boolean
  embeddedCounts?: boolean
  retryInterval?: SubtitleRetryInterval
  retryDays?: SubtitleRetryDays
  autoSync?: boolean
  translation?: { enabled?: boolean; baseUrl?: string | null; model?: string; apiKey?: string }
}

export interface SubtitleSource {
  id: SubtitleSourceId
  enabled: boolean
  configured: boolean
  username: string | null
  status: 'ok' | 'quota' | 'error' | null
  message: string | null
  resetAt: string | null
  foundThisWeek: number
}

export interface SubtitleSourcePatch {
  enabled?: boolean
  apiKey?: string
  username?: string
  password?: string
}

export interface SubtitleMissingItem {
  mediaFileId: string
  mediaType: MediaFileMediaType
  tmdbId: number
  title: string | null
  seasonNumber: number | null
  episodeNumber: number | null
  posterUrl: string | null
  machineTranslated: boolean
  nextSearchAt: string | null
}

export interface SubtitleCoverage {
  total: number
  withChinese: number
  external: number
  embedded: number
  missing: number
  missingSample: SubtitleMissingItem[]
}
