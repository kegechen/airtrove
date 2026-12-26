import type { DownloadFailureCode, DownloadStatus } from '../downloads'
import type { ConnectionPatch } from './common'
import type { HostedAttachment, HostedQueueReason } from './platform'
import type { DownloadUploadPartGrant, StorageDirectoryKey } from './storage'

export type ConnectorCapability = 'library.import' | 'music.playlists.read'
export type ConnectorAuthMode = string

export interface ConnectorAuthField {
  name: string
  type: 'text' | 'password'
  required: boolean
}

export type ConnectorAuthChallenge =
  | {
      type: 'qr'
      url: string
      format?: 'image'
      purpose: 'login' | 'verification'
      progress: 'waiting_scan' | 'waiting_confirmation'
      expiresAt: string
    }
  | {
      type: 'form'
      action: string
      fields: ConnectorAuthField[]
      expiresAt: string
    }
  | {
      type: 'redirect'
      url: string
      expiresAt: string
    }
  | {
      type: 'device'
      url: string
      userCode: string
      interval: number
      expiresAt: string
    }

export type DownloadSearchTarget = 'music' | 'ebook' | 'audiobook'

/** [spec: indexing/anynab/searched-manually] */
export interface ReleaseOrigin {
  name: string
  url: string | null
}

export interface IndexerSearchItem {
  id: string
  resourceRef?: string
  resourceRefExpiresAt?: string
  downloadTarget: DownloadSearchTarget | null
  title: string
  fileName: string | null
  indexer: string
  /** [spec: indexing/anynab/searched-manually] */
  origin?: ReleaseOrigin
  size: number | null
  seeders: number | null
  leechers: number | null
  files: number | null
  protocol: string | null
  publishDate: string | null
  downloadUrl: string | null
  magnetUrl: string | null
  infoUrl: string | null
  infoHash: string | null
  /** [spec: requests/share-same-rules] */
  provider?: string
  /** [spec: indexing/anynab/share-drives-named] */
  providerName?: string
  /** [spec: requests/share-falls-back] */
  passcode?: string
  categories: string[]
  categoryIds: number[]
  indexerFlags: string[]
  imdbId: number | null
  tmdbId: number | null
  tvdbId: number | null
  /** [spec: music/get/albums/album-not-taken-from-one-song] */
  track?: string
  durationMs?: number
  /** [spec: indexing/indexers/usenet-releases-read] */
  grabs?: number
  group?: string
  poster?: string
}

export interface Torrent {
  id: string
  mediaKey?: string
  expiresAt?: string
  title: string
  size: number | null
  publishDate: string | null
  quality: {
    resolution: '2160p' | '1080p' | '720p' | '480p' | '360p' | 'other'
    source: string
    codec: string | null
    hdr: string | null
    audio: string | null
    tier: 'excellent' | 'good' | 'watchable' | 'poor' | 'unknown'
    warnings: Array<'lowQualitySource' | 'screenerSource'>
  }
  availability: {
    tier: 'direct' | 'high' | 'medium' | 'low' | 'none' | 'unknown'
  }
  links: {
    self: string
  }
  resourceRef?: string
  resourceRefExpiresAt?: string
}

export interface TorrentFull extends Torrent {
  indexer: string
  origin?: ReleaseOrigin | null
  downloadTarget: DownloadSearchTarget | null
  fileName: string | null
  seeders: number | null
  leechers: number | null
  files: number | null
  sourceType: DownloadSourceType
  infoUrl: string | null
  categories: string[]
  categoryIds: number[]
  indexerFlags: string[]
  imdbId: number | null
  tmdbId: number | null
  tvdbId: number | null
  track?: string
  durationMs?: number
}

/** [spec: requests/manual-ingest-methods] */
export interface ShareReleaseFull extends Omit<TorrentFull, 'sourceType'> {
  sourceType: 'share'
  provider: string
  providerName?: string | null
  /** [spec: requests/manual-share-page-link] */
  shareUrl: string
  passcode: string | null
}

/** [spec: indexing/indexers/usenet-releases-shown] */
export interface UsenetReleaseFull extends Omit<TorrentFull, 'sourceType'> {
  sourceType: 'usenet'
  grabs: number | null
  group: string | null
  poster: string | null
}

export type ReleaseFull = TorrentFull | ShareReleaseFull | UsenetReleaseFull

// [spec: indexing/search/manual-streamed]
export const RELEASE_SEARCH_STREAM_TYPE = 'application/x-ndjson'

/** [spec: requests/manual-ingest-methods] [spec: requests/ingest-action-table] */
export interface IngestCapabilities {
  storageKind: string
  transfersShares: boolean
  instantSources: string[]
}

export interface IngestDestinationSummary {
  storageId: string
  name: string
  kind: string
  isDefault: boolean
  automaticFor: StorageDirectoryKey[]
  capabilities: IngestCapabilities
}

export const INDEXER_KINDS = [
  'prowlarr',
  'knaben',
  'jackett',
  'torznab',
  'newznab',
  'anynab',
  'yts',
  'torrentscsv',
  'subsplease',
] as const
export type IndexerKind = (typeof INDEXER_KINDS)[number]

export const INDEXER_KIND_LABELS: Record<IndexerKind, string> = {
  prowlarr: 'Prowlarr',
  knaben: 'Knaben',
  jackett: 'Torznab',
  torznab: 'Torznab',
  newznab: 'Newznab',
  anynab: 'Anynab',
  yts: 'YTS',
  torrentscsv: 'TorrentsCSV',
  subsplease: 'SubsPlease',
}
export const INDEXER_CHECK_KINDS = ['probe', 'search'] as const
export type IndexerCheckKind = (typeof INDEXER_CHECK_KINDS)[number]
export const DEFAULT_KNABEN_ENDPOINT = 'https://api.knaben.org/v1'

export const SHARE_TRANSFER_STATUSES = ['transferring', 'completed', 'failed'] as const
export type ShareTransferStatus = (typeof SHARE_TRANSFER_STATUSES)[number]
/** [spec: requests/manual-ingest-attempts] */
export const SHARE_TRANSFER_FAILURES = [
  'share-unreadable',
  'no-matching-files',
  'file-missing',
  'no-digest',
  'not-on-target',
  'refused',
  'transfer-failed',
] as const
export type ShareTransferFailure = (typeof SHARE_TRANSFER_FAILURES)[number]

/** [spec: requests/manual-ingest-attempts] */
export const INGEST_ATTEMPT_KINDS = ['transfer', 'instant', 'download'] as const
export type IngestAttemptKind = (typeof INGEST_ATTEMPT_KINDS)[number]
export const INGEST_ATTEMPT_STATUSES = ['active', 'completed', 'failed', 'canceled'] as const
export type IngestAttemptStatus = (typeof INGEST_ATTEMPT_STATUSES)[number]

export interface IngestAttempt {
  id: string
  kind: IngestAttemptKind
  releaseTitle: string
  storageName: string | null
  status: IngestAttemptStatus
  reason: ShareTransferFailure | null
  detail: string | null
  createdAt: string
  updatedAt: string
}

export interface IngestAttemptFailedProblem {
  reason: ShareTransferFailure | null
}

export const INDEXER_SERVED_KINDS = ['movie', 'tv', 'album', 'song', 'ebook', 'audiobook'] as const
export type IndexerServedKind = (typeof INDEXER_SERVED_KINDS)[number]

export interface IndexerSummary {
  id: string
  description: string | null
  kind: IndexerKind
  endpoint: string
  enabled: boolean
  builtIn: boolean
  priority: number
  serves: IndexerServedKind[] | null
  healthStatus: 'unknown' | 'online' | 'offline'
  healthMessage: string | null
  healthCheckedAt: string | null
  createdAt: string
  updatedAt: string
}

export const ADDON_CONFIG_FIELD_TYPES = ['string', 'number', 'boolean', 'select'] as const
export type AddonConfigFieldType = (typeof ADDON_CONFIG_FIELD_TYPES)[number]

/** [spec: indexing/anynab/added-by-url] */
export interface AddonConfigField {
  key: string
  label: string
  type: AddonConfigFieldType
  required: boolean
  secret: boolean
  options: { value: string; label: string }[]
}

/** [spec: indexing/anynab/added-by-url] [spec: indexing/anynab/duplicate-warned] */
export interface IndexerAddonManifest {
  id: string
  name: string
  version: string | null
  description: string | null
  homepage: string | null
  auth: 'bearer' | 'none'
  config: AddonConfigField[]
  serves: IndexerServedKind[]
  protocols: string[]
  duplicateOf: { id: string; name: string } | null
}

export const ADDON_TRUSTED_OPTION = 'trusted'
export const ADDON_CONFIG_PREFIX = 'config.'

export interface IndexerDetails extends IndexerSummary {
  credentials: Record<string, string>
  options: Record<string, string>
}

export interface IndexerHealth {
  status: 'unknown' | 'online' | 'offline'
  message: string | null
  checkedAt: string | null
}

export interface IndexerInput {
  description?: string
  kind: IndexerKind
  endpoint: string
  credentials: Record<string, string>
  options: Record<string, string>
  enabled: boolean
  priority?: number
}

export interface IndexerCheck {
  checkedAt: string
  ok: boolean
  latencyMs: number
  message: string | null
}

export interface IndexerActivity {
  indexerId: string
  checks: IndexerCheck[]
  averageLatencyMs: number | null
  failingSince: string | null
  requestsFoundThisWeek: number
  averageResults: number | null
}

export interface SaveTarget {
  url: string
}

export const DOWNLOADER_KINDS = ['agent', 'hosted'] as const
export type DownloaderKind = (typeof DOWNLOADER_KINDS)[number]
export const NODE_DOWNLOADER_KINDS: readonly DownloaderKind[] = ['agent', 'hosted']
export const ADMIN_DOWNLOADER_KINDS = ['agent'] as const satisfies readonly DownloaderKind[]
export const HOSTED_DOWNLOADER_KIND = 'hosted' satisfies DownloaderKind
export type DownloadSourceType = 'http' | 'magnet' | 'torrent_url'

export const DOWNLOAD_UPLOAD_STATUSES = ['open', 'completed', 'canceled'] as const
export type DownloadUploadStatus = (typeof DOWNLOAD_UPLOAD_STATUSES)[number]

export interface DownloadUploadSession {
  id: string
  downloadId: string
  storageId: string
  objectKey: string
  fileName: string
  contentType: string | null
  fileIdx: number | null
  totalBytes: number
  partSizeBytes: number
  partCount: number
  status: DownloadUploadStatus
  resultEtag: string | null
  expiresAt: number
  completedAt: number | null
  canceledAt: number | null
  createdAt: number
  updatedAt: number
  parts?: DownloadUploadPartGrant[]
  uploadedParts?: Array<{ partNumber: number; etag: string }>
  uploadMode?: 'content_range' | 'sequential'
  uploadUrl?: string
  partHashState?: 'sha1'
}

interface LocalDownloadBase {
  id: string
  expiresAt: string
  links: { self: string }
}

export type LocalDownload = LocalDownloadBase &
  ({ kind: 'magnet'; href: string } | { kind: 'file'; href: string; filename: string; mediaType: string })

export interface DownloaderChoice {
  id: string
  description: string | null
  kind: DownloaderKind
  supportedSourceTypes: DownloadSourceType[]
  enabled: boolean
  healthStatus: 'unknown' | 'online' | 'offline'
}

export interface DownloaderSummary extends DownloaderChoice {
  healthMessage: string | null
  healthCheckedAt: string | null
  node: DownloaderNode | null
  attachment?: HostedAttachment
  activity?: DownloaderActivity
  totals?: DownloaderNodeTotals | null
  createdAt: string
  updatedAt: string
}

export interface DownloaderActivity {
  activeCount: number
  unfinishedCount: number
  downloadBps: number
  weekBytes: number
}

export interface DownloaderNodeTotals {
  activeCount: number
  waitingCount: number
  stoppedCount: number
  downloadBps: number
  uploadBps: number
  diskFreeBytes: number | null
  diskTotalBytes: number | null
  maxConcurrentTasks: number | null
}

export const ENTITLEMENT_ENDED_ERROR = 'entitlement_ended'

export interface DownloaderNode {
  keyThumbprint: string
  nodeName: string | null
  joinedAt: string
  agentVersion: string | null
  agentCommit?: string | null
  platform: string | null
  capabilities: string[]
  lastSeenAt: string | null
}

export interface DownloaderJoinCode {
  id: string
  joinCode: string
  instanceUrl: string
  expiresAt: string
}

export interface DownloaderJoinCodeStatus {
  id: string
  downloaderId: string
  expiresAt: string
  usedAt: string | null
  revokedAt: string | null
}

export interface NodePublicKey {
  kty: 'OKP'
  crv: 'Ed25519'
  x: string
}

interface DownloaderJoinNode {
  nodePublicKey: NodePublicKey
  nodeName?: string
  agentVersion?: string
  agentCommit?: string
  platform?: string
}

export type DownloaderJoinInput = DownloaderJoinNode & { joinCode: string }

export interface DownloaderJoinResult {
  downloaderId: string
  links: { node: string }
  sessionUrl: string
  nodeKeyThumbprint: string
}

export interface DownloaderDetails extends DownloaderSummary {
  options: Record<string, string>
}

export interface DownloaderHealth {
  status: 'unknown' | 'online' | 'offline'
  message: string | null
  checkedAt: string | null
}

export interface DownloaderInput {
  description?: string
  kind: DownloaderKind
  options: Record<string, string>
  enabled: boolean
}

export type DownloaderPatch = Omit<ConnectionPatch<DownloaderInput>, 'credentials'>

export const LEFT_OUT_REASONS = [
  'unsafe-path',
  'junk',
  'not-media',
  'wrong-format',
  'extra-video',
  'episode-in-film',
  'names-another-work',
  'no-episode-number',
  'no-track-match',
  'tags-not-album',
  'duration-mismatch',
  'performance-mismatch',
  'disc-mismatch',
  'folder-not-album',
  'not-this-book',
  'outside-folder',
  'duplicate-position',
  'chapter-gap',
  'chapter-count-mismatch',
  'not-wanted-episode',
] as const

export type LeftOutReason = (typeof LEFT_OUT_REASONS)[number]

/** [spec: requests/season-share-episodes] */
export interface WantedEpisodes {
  seasonNumber: number
  episodeNumbers: number[]
}

export interface LeftOutFile {
  path: string
  reason: LeftOutReason
}

export type DownloadTaskStatus = DownloadStatus

export interface DownloadTaskSummary {
  id: string
  downloaderId: string
  downloaderName: string
  downloaderKind: DownloaderKind
  sourceType: 'http' | 'magnet' | 'torrent_url'
  sourceUri: string
  name: string
  targetFolder: string
  category: string | null
  tags: string[]
  status: DownloadTaskStatus
  stage?: 'downloading' | 'uploading' | null
  downloadedBytes: number
  storageUploadedBytes: number
  totalBytes: number | null
  downloadBps: number
  storageUploadBps: number
  connections: number | null
  seeders: number | null
  errorMessage: string | null
  failureCode: DownloadFailureCode | null
  outputObjectId?: string | null
}

export interface DownloadTaskPage {
  items: DownloadTaskSummary[]
  total: number
  page: number
  pageSize: number
}

export const DOWNLOAD_WORK_KINDS = ['film', 'series', 'episode', 'book', 'album', 'song'] as const
export type DownloadWorkKind = (typeof DOWNLOAD_WORK_KINDS)[number]

export interface DownloadWorkLabel {
  title: string
  creators: string[]
  imageUrl: string | null
}

export interface DownloadWork {
  kind: DownloadWorkKind
  mediaKey: string
  title: string
  creators: string[]
  year: string | null
  imageUrl: string | null
  backdropUrl: string | null
  overview: string | null
  seasonNumber: number | null
  episodeNumber: number | null
}

export interface DownloadSummary extends Omit<DownloadTaskSummary, 'sourceUri' | 'downloaderKind'> {
  work?: DownloadWork
  downloaderKind: DownloaderKind | null
  queueReason?: HostedQueueReason
  managementSupported: boolean
  monitoringSupported: boolean
  submissionRecoverySupported: boolean
  pollingRequired: boolean
  resourceKey: string
  resourceKind: 'search_result'
  leftOutFiles: LeftOutFile[]
}

export interface DownloadFile {
  fileIdx: number
  path: string
  sizeBytes: number
  links: { stream: string }
}

export interface DownloadPage {
  items: DownloadSummary[]
  total: number
  page: number
  pageSize: number
}

export interface CreateDownloadInput {
  downloaderId: string
  uri: string
  sourceType: DownloadSourceType
  title?: string
  category?: string
  targetSubdirectory?: string
  tags?: string[]
}

export interface CreateDownloadResult {
  downloaderId: string
  status: 'queued' | 'submitted'
  downloadRecordId?: string
}

export const AVAILABILITY_STATES = ['available', 'downloading', 'requested', 'none'] as const
export type AvailabilityState = (typeof AVAILABILITY_STATES)[number]

export interface AdminDownloadTask {
  id: string
  status: DownloadTaskStatus
  stage: 'downloading' | 'uploading' | null
  name: string
  resourceKey: string
  downloaderId: string
  downloaderName: string
  requester: { id: string; name: string }
  request: {
    id: string
    title: string
    year: string | null
    imageUrl: string | null
    seasonNumber: number | null
    indexer: string | null
    grade: string | null
  } | null
  work: DownloadWork | null
  infoHash: string | null
  totalBytes: number | null
  downloadedBytes: number
  storageUploadedBytes: number
  downloadBps: number
  storageUploadBps: number
  connections: number | null
  seeders: number | null
  pausable: boolean
  error: string | null
  failureCode: DownloadFailureCode | null
  createdAt: string
  updatedAt: string
  completedAt: string | null
}

export type DownloadTaskGroup = 'active' | 'queued' | 'completed' | 'failed'

export interface AdminDownloadTaskPage {
  items: AdminDownloadTask[]
  pagination: { page: number; pageSize: number; totalItems: number; totalPages: number }
  counts: Record<'all' | DownloadTaskGroup, number>
}

export interface AdminDownloadTaskDetails extends AdminDownloadTask {
  storage: { id: string; name: string } | null
  destination: string | null
  pieces: { count: number; length: number } | null
  files: Array<{ path: string; sizeBytes: number }>
  watch: AdminDownloadTaskWatch | null
  live: AdminDownloadTaskLive | null
}

export interface AdminDownloadTaskLive {
  connections: number
  seeders: number | null
  peers: Array<{ address: string; client: string | null; downloadBps: number; uploadBps: number; progress: number }>
  files: Array<{ path: string; sizeBytes: number; completedBytes: number }>
}

export type AdminDownloadTaskWatch =
  | { kind: 'movie'; tmdbId: number }
  | { kind: 'episode'; tmdbId: number; seasonNumber: number; episodeNumber: number }

export interface LanCacheActiveItem {
  fileId: string
  fileName: string
  downloadedBytes: number
  totalBytes: number
  speedBps: number
}

export interface LanCacheQueuedItem {
  fileId: string
  fileName: string
  totalBytes: number
}

export interface LanCacheFailedItem {
  fileId: string
  fileName: string
  error: string
  failedAt: number
}

export interface LanCacheNodeStatus {
  downloaderId: string
  nodeName: string | null
  online: boolean
  lanServe: boolean
  lanUrl: string | null
  cacheUsedBytes: number
  cacheMaxBytes: number
  cachedCount: number
  watchCount: number
  prefetchConcurrency?: number
  perStorageConcurrency?: number
  active: LanCacheActiveItem[]
  queued: LanCacheQueuedItem[]
  recentFailed: LanCacheFailedItem[]
}

export interface LanCacheStatusResponse {
  nodes: LanCacheNodeStatus[]
}

export type LanCachePrefetchRequest =
  | {
      fileIds: string[]
      downloaderId?: string
    }
  | {
      mediaType: 'movie' | 'series'
      tmdbId: number
      seasonNumber?: number
      episodeNumber?: number
      downloaderId?: string
    }

export interface LanCachePrefetchResponse {
  downloaderId: string
  nodeName: string | null
  totalMatched: number
  truncated: boolean
  queued: number
  skippedCached: number
  skippedActive: number
  skippedTooLarge: number
  skippedUnsupported: number
}

export interface LanCacheCancelRequest {
  downloaderId?: string
  fileId?: string
}

export interface LanCacheCancelResponse {
  canceledActive: number
  canceledQueued: number
}
