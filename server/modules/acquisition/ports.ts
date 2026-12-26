import type { ArchivedFile } from '@server/kernel/domain/media-file'
import { ResourceConflictError } from '@server/kernel/errors'
import type { FailureStreaks } from '@server/kernel/health'
import type { HostedUsageRecord } from '@server/modules/platform'
import type { CopyProgress } from '@server/modules/storage'
import type { DownloadStatus } from '@shared/downloads'
import type {
  CreateDownloadInput,
  DownloaderInput,
  DownloaderKind,
  DownloadUploadStatus,
  DownloadWork,
  DownloadWorkLabel,
  IndexerAddonManifest,
  IndexerInput,
  IndexerKind,
  IndexerSearchItem,
  LeftOutFile,
  NodePublicKey,
  ShareTransferFailure,
  ShareTransferStatus,
} from '@shared/types/acquisition'
import type { RequestKind } from '@shared/types/common'
import type { MusicExternalId } from '@shared/types/metadata'
import type { HostedAttachment } from '@shared/types/platform'
import type { TorrentLookUp } from './domain/checked-pieces'
import type { DownloadRecord } from './domain/download'
import type { StreamLayout } from './domain/download-stream'
import type { IndexerCapabilities } from './domain/indexer-capabilities'
import type { NodeRpcAnswer, NodeRpcCall } from './domain/node-rpc'

export type { FailureStreak, FailureStreaks } from '@server/kernel/health'
export type { HostedUsageRecord } from '@server/modules/platform'
export type { DownloadRecord, DownloadSpec } from './domain/download'
export type { DownloadStatus }

export interface ConnectorConfig {
  endpoint: string
  credentials: Record<string, string>
  options: Record<string, string>
}

export type DownloaderConfig = Pick<ConnectorConfig, 'options'>

export interface DownloaderGateway {
  readonly supportedSourceTypes: ReadonlyArray<CreateDownloadInput['sourceType']>
  readonly supportsIdempotentSubmission?: boolean
  submit(config: DownloaderConfig, input: CreateDownloadInput, idempotencyKey?: string): Promise<void>
}

// [spec: downloads/tasks/routing/none-set-up]
export class NoDownloaderSetUpError extends ResourceConflictError {
  constructor() {
    super('No downloader is set up. An administrator adds one under Admin › Downloads.')
    this.name = 'NoDownloaderSetUpError'
  }
}

export class StorageFullError extends ResourceConflictError {
  readonly storageName: string
  readonly usedBytes: number
  readonly totalBytes: number
  readonly releaseBytes: number | null
  constructor(input: { storageName: string; usedBytes: number; totalBytes: number; releaseBytes: number | null }) {
    super(
      input.releaseBytes !== null && input.usedBytes < input.totalBytes
        ? `Storage "${input.storageName}" does not have enough free space for this download.`
        : `Storage "${input.storageName}" is full.`,
    )
    this.name = 'StorageFullError'
    this.storageName = input.storageName
    this.usedBytes = input.usedBytes
    this.totalBytes = input.totalBytes
    this.releaseBytes = input.releaseBytes
  }
}

export class DownloadSubmissionRejectedError extends Error {}
export class DownloadSubmissionUnknownError extends Error {}
export class IndexerSearchError extends Error {
  readonly retryAfterMs?: number
  constructor(message: string, options?: ErrorOptions & { retryAfterMs?: number }) {
    super(message, options)
    this.retryAfterMs = options?.retryAfterMs
  }
}
export class IndexerCoolingDownError extends IndexerSearchError {
  constructor() {
    super('Indexer cooling down')
    this.name = 'IndexerCoolingDownError'
  }
}

export interface DownloadsRepo {
  findByIdempotency(userId: string, key: string): Promise<DownloadRecord | null>
  create(record: DownloadRecord): Promise<boolean>
  get(userId: string, id: string): Promise<DownloadRecord | null>
  findById(id: string): Promise<DownloadRecord | null>
  forgetRequester(requestId: string): Promise<void>
  forgetMember(userId: string): Promise<void>
  listForMedia(mediaKeys: readonly string[], statuses: readonly DownloadStatus[]): Promise<DownloadRecord[]>
  getAssigned(downloaderId: string, id: string): Promise<DownloadRecord | null>
  listAssigned(downloaderId: string, statuses: readonly DownloadStatus[]): Promise<DownloadRecord[]>
  listAutoRoutedInQueue(downloaderId: string, limit: number): Promise<DownloadRecord[]>
  listPausedBefore(before: string, limit: number): Promise<DownloadRecord[]>
  listReconciliationCandidates(limit: number): Promise<DownloadRecord[]>
  list(
    userId: string,
    input: { status?: DownloadStatus; page: number; pageSize: number },
  ): Promise<{ items: DownloadRecord[]; total: number }>
  overview(userId: string): Promise<DownloadOverviewRecord>
  update(
    userId: string,
    id: string,
    expectedUpdatedAt: string,
    patch: Partial<DownloadRecord>,
  ): Promise<DownloadRecord | null>
  delete(userId: string, id: string, expectedUpdatedAt: string): Promise<boolean>
  listByIdempotencyPrefix(
    userId: string,
    prefix: string,
    statuses?: readonly DownloadStatus[],
  ): Promise<DownloadRecord[]>
  listForRequest(requestId: string): Promise<DownloadRecord[]>
  countByIndexerSince(since: string): Promise<Record<string, number>>
  listOnNode(downloaderNodeId: string, statuses: readonly DownloadStatus[]): Promise<DownloadRecord[]>
  failUnfinished(downloaderId: string, error: string, now: string): Promise<DownloadRecord[]>
  recordLeftOutFiles(id: string, files: LeftOutFile[]): Promise<void>
  listAll(
    filter: AdminDownloadFilter & { statuses?: readonly DownloadStatus[]; page: number; pageSize: number },
  ): Promise<{ items: OwnedDownloadRecord[]; total: number }>
  findOwnedById(id: string): Promise<OwnedDownloadRecord | null>
  countByStatus(filter: AdminDownloadFilter): Promise<Partial<Record<DownloadStatus, number>>>
  activityByDownloader(since: string): Promise<DownloaderActivityRecord[]>
}

export interface AdminDownloadFilter {
  downloaderId?: string
  requesterId?: string
}

export interface OwnedDownloadRecord extends DownloadRecord {
  ownerName: string
}

export interface DownloadOverviewRecord {
  counts: Partial<Record<DownloadStatus, number>>
  total: number
  downloadBps: number
}

export interface DownloaderActivityRecord {
  downloaderId: string
  activeCount: number
  unfinishedCount: number
  downloadBps: number
  weekBytes: number
}

export interface ReleaseSearchRecord {
  id: string
  userId: string
  querySignature: string
  releases: { id: string; item: IndexerSearchItem }[]
  expiresAt: string
  createdAt: string
}

export interface ReleaseSearchesRepo {
  save(record: ReleaseSearchRecord): Promise<void>
  get(userId: string, id: string, now: number): Promise<ReleaseSearchRecord | null>
  findRelease(
    userId: string,
    releaseId: string,
    now: number,
  ): Promise<{ item: IndexerSearchItem; expiresAt: string } | null>
  purgeExpired(now: number, limit: number): Promise<number>
}

export type SearchIntent =
  | { kind: 'movie'; title: string }
  | { kind: 'tv'; title: string; season?: number; episode?: number }
  | { kind: 'album' | 'song'; artist?: string; title: string }
  | { kind: 'ebook' | 'audiobook' | 'music' | 'video' }

export interface IndexerSearchInput {
  intent?: SearchIntent
  broadFallback?: boolean
  query: string
  searchType?: 'search' | 'audiosearch' | 'booksearch'
  categories?: number[]
  title?: string
  year?: string
  /** [spec: indexing/anynab/searched-by-every-name] */
  names?: string[]
  alternateName?: boolean
  kind?: 'movie' | 'tv'
  imdbId?: string
  tmdbId?: number
  tvdbId?: number
  author?: string
  isbn?: string
  musicbrainzReleaseGroupId?: string
  musicbrainzRecordingId?: string
  /** [spec: requests/share-outranks-torrent] */
  protocol?: string
  /** [spec: requests/share-search-scope] */
  providers?: string[]
}

export type ResolvedDownloadSource = Pick<CreateDownloadInput, 'uri' | 'sourceType'>

export type { IndexerCapabilities, IndexerReach } from './domain/indexer-capabilities'

export interface IndexerSearchPage {
  items: IndexerSearchItem[]
  more: boolean
  cursor?: string
  failedSources?: string[]
  invalidReleases?: number
}

export interface IndexerGateway {
  capabilities(config: ConnectorConfig, refresh: boolean): Promise<IndexerCapabilities>
  describe?(config: ConnectorConfig, refresh: boolean): Promise<Omit<IndexerAddonManifest, 'duplicateOf'>>
  searchPage?(
    config: ConnectorConfig,
    input: IndexerSearchInput,
    batch: number,
    cursor?: string,
  ): Promise<IndexerSearchPage>
  searchAll?(config: ConnectorConfig, input: IndexerSearchInput): Promise<IndexerSearchPage>
  search(config: ConnectorConfig, input: IndexerSearchInput): Promise<IndexerSearchItem[]>
  probe(config: ConnectorConfig): Promise<void>
  matchesDownloadUrl(config: ConnectorConfig, uri: string): boolean
  resolveDownloadSource(
    config: ConnectorConfig,
    uri: string,
    asMagnet?: boolean,
  ): Promise<ResolvedDownloadSource | null>
  fileUrl?(config: ConnectorConfig, uri: string): string | Promise<string>
}

export interface FulfilmentSearchOutcome<T> {
  choice: T | null
  indexerId: string | null
  releases: IndexerSearchItem[]
  answered: boolean
  origins: Map<IndexerSearchItem, string>
  failedSources?: string[]
}

export interface ShareTransferRecord {
  id: string
  requestId: string | null
  indexerId: string | null
  storageId: string
  mediaKey: string
  category: string | null
  releaseId: string
  releaseTitle: string
  shareUrl: string
  passcode: string | null
  status: ShareTransferStatus
  error: ShareTransferFailure | null
  errorDetail?: string | null
  progress: Record<string, CopyProgress>
  filedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ShareTransfersRepo {
  create(record: ShareTransferRecord): Promise<boolean>
  findById(id: string): Promise<ShareTransferRecord | null>
  listForRequest(requestId: string): Promise<ShareTransferRecord[]>
  findForRelease(requestId: string | null, releaseId: string, storageId: string): Promise<ShareTransferRecord | null>
  resume(id: string, expectedUpdatedAt: number): Promise<ShareTransferRecord | null>
  saveProgress(
    id: string,
    progress: Record<string, CopyProgress>,
    expectedUpdatedAt: number,
  ): Promise<ShareTransferRecord | null>
  complete(id: string, filedAt: number, expectedUpdatedAt: number): Promise<ShareTransferRecord | null>
  fail(
    id: string,
    error: ShareTransferFailure,
    expectedUpdatedAt: number,
    detail?: string | null,
  ): Promise<ShareTransferRecord | null>
  /** [spec: requests/share-passcode-sealed] */
  sealUnsealedPasscodes?(): Promise<number>
}

export class IndexerRefusedError extends Error {
  readonly retryAfterMs?: number
  constructor(message: string, options?: ErrorOptions & { retryAfterMs?: number }) {
    super(message, options)
    this.name = 'IndexerRefusedError'
    this.retryAfterMs = options?.retryAfterMs
  }
}

export class IndexerNotConfiguredError extends Error {
  constructor() {
    super('No enabled indexers are configured.')
    this.name = 'IndexerNotConfiguredError'
  }
}

/** [spec: requests/manual-share-search-unavailable] */
export class ShareIndexersNotConfiguredError extends Error {
  constructor() {
    super('No enabled indexer serves cloud-drive shares.')
    this.name = 'ShareIndexersNotConfiguredError'
  }
}

export type ConnectorHealthStatus = 'unknown' | 'online' | 'offline'

export interface ConnectorHealthPatch {
  status: 'online' | 'offline'
  message: string
  checkedAt: string
}

export interface DownloaderRecord {
  id: string
  description: string | null
  kind: DownloaderKind
  config: DownloaderConfig
  enabled: boolean
  healthStatus: ConnectorHealthStatus
  healthMessage: string | null
  healthCheckedAt: string | null
  node: DownloaderNodeRecord | null
  nodes: DownloaderNodeRecord[]
  attachment: HostedAttachment | null
  createdAt: string
  updatedAt: string
}

export interface DownloaderNodeRecord {
  id: string
  publicKey: NodePublicKey
  keyThumbprint: string
  nodeName: string | null
  agentVersion: string | null
  agentCommit?: string | null
  platform: string | null
  capabilities: string[] | null
  joinedAt: string
  lastSeenAt: string | null
}

export interface DownloaderNodePresence {
  nodeId?: string | null
  online: boolean
  at: string
  agentVersion?: string | null
  agentCommit?: string | null
  platform?: string | null
  capabilities?: string[] | null
}

export interface DownloadersRepo extends FailureStreaks {
  list(): Promise<DownloaderRecord[]>
  get(id: string): Promise<DownloaderRecord | null>
  getEnabled(id: string): Promise<DownloaderRecord | null>
  listEnabled(): Promise<DownloaderRecord[]>
  create(input: DownloaderInput): Promise<DownloaderRecord>
  update(id: string, input: DownloaderInput, expectedUpdatedAt: string): Promise<DownloaderRecord | null>
  delete(id: string, expectedUpdatedAt: string): Promise<boolean>
  setHealth(id: string, health: ConnectorHealthPatch): Promise<DownloaderRecord | null>
  recordNodePresence(id: string, presence: DownloaderNodePresence): Promise<void>
  issueJoinCode(input: {
    id: string
    downloaderId: string
    codeHash: string
    expiresAt: number
    now: number
  }): Promise<void>
  findJoinCode(codeHash: string, now: number): Promise<{ id: string; downloaderId: string } | null>
  getJoinCode(
    downloaderId: string,
    id: string,
  ): Promise<{ id: string; expiresAt: number; usedAt: number | null; revokedAt: number | null } | null>
  bindNode(input: {
    joinCodeId: string
    downloaderId: string
    node: DownloaderNodeRecord
    replace: boolean
    now: number
  }): Promise<DownloaderRecord | null>
  getHosted(): Promise<DownloaderRecord | null>
  ensureHosted(input: { description: string; now: string }): Promise<DownloaderRecord>
  provisionHosted(id: string, attachment: HostedAttachment | null, now: string): Promise<DownloaderRecord | null>
  revokeHosted(id: string, now: number): Promise<DownloaderRecord | null>
}

export interface HostedUsageRepo {
  get(period: string): Promise<HostedUsageRecord>
  add(period: string, input: { downloadedBytes: number; uploadedBytes: number; now: number }): Promise<void>
}

export interface NodeProof {
  publicKey: NodePublicKey
  keyThumbprint: string
  jti: string
  iat: number
}

export interface NodeProofVerifier {
  verify(proof: string | undefined, request: { method: string; url: string }): Promise<NodeProof>
}

export class InvalidNodeProofError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'InvalidNodeProofError'
  }
}

export interface IndexerRecord {
  recovery?: { failures: number; retryAt: number }
  id: string
  description: string | null
  kind: IndexerKind
  config: ConnectorConfig
  enabled: boolean
  healthStatus: ConnectorHealthStatus
  healthMessage: string | null
  healthCheckedAt: string | null
  priority: number
  createdAt: string
  updatedAt: string
}

export interface IndexerCheckInput {
  indexerId: string
  kind: 'probe' | 'search'
  checkedAt: number
  ok: boolean
  latencyMs: number
  resultCount?: number | null
  message?: string | null
}

export interface IndexerChecksRepo {
  add(input: IndexerCheckInput): Promise<void>
  listSince(since: number): Promise<Array<Required<IndexerCheckInput>>>
  deleteBefore(before: number): Promise<void>
}

export interface IndexersRepo extends FailureStreaks {
  claimRetry(row: IndexerRecord, until: number): Promise<boolean>
  recordResult(
    row: IndexerRecord,
    ok: boolean,
    now: number,
    retryAfterMs?: number,
  ): Promise<{ failures: number; retryAt: number } | null>
  sealUnsealedCredentials(): Promise<number>
  list(): Promise<IndexerRecord[]>
  get(id: string): Promise<IndexerRecord | null>
  listEnabled(): Promise<IndexerRecord[]>
  create(input: IndexerInput): Promise<IndexerRecord>
  update(id: string, input: IndexerInput, expectedUpdatedAt: string): Promise<IndexerRecord | null>
  delete(id: string, expectedUpdatedAt: string): Promise<boolean>
  setHealth(id: string, health: ConnectorHealthPatch): Promise<IndexerRecord | null>
}

export interface DownloadReconciliationQueue {
  enqueue(input: { userId: string; downloadId: string }, delaySeconds?: number): Promise<void>
}

export interface DownloadUploadPartRecord {
  partNumber: number
  etag: string
}

export interface DownloadUploadRecord {
  id: string
  downloadId: string
  storageId: string
  idempotencyKey: string | null
  requestHash: string | null
  objectKey: string
  fileName: string
  contentType: string | null
  fileIdx: number | null
  fileCount: number
  totalBytes: number
  partSizeBytes: number
  partCount: number
  providerUploadId: string
  status: DownloadUploadStatus
  completedParts: DownloadUploadPartRecord[]
  resultEtag: string | null
  expiresAt: number
  completedAt: number | null
  canceledAt: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface DownloadUploadsRepo {
  recordPart(upload: DownloadUploadRecord, part: DownloadUploadPartRecord): Promise<boolean>
  create(record: DownloadUploadRecord): Promise<boolean>
  get(downloadId: string, uploadId: string): Promise<DownloadUploadRecord | null>
  findByIdempotency(downloadId: string, idempotencyKey: string): Promise<DownloadUploadRecord | null>
  listByDownload(downloadId: string): Promise<DownloadUploadRecord[]>
  complete(
    downloadId: string,
    uploadId: string,
    expectedUpdatedAt: number,
    input: { parts: DownloadUploadPartRecord[]; resultEtag: string | null; completedAt: number },
  ): Promise<DownloadUploadRecord | null>
  cancel(
    downloadId: string,
    uploadId: string,
    expectedUpdatedAt: number,
    canceledAt: number,
  ): Promise<DownloadUploadRecord | null>
  reopen(
    downloadId: string,
    uploadId: string,
    expectedUpdatedAt: number,
    input: Pick<
      DownloadUploadRecord,
      | 'requestHash'
      | 'objectKey'
      | 'fileName'
      | 'contentType'
      | 'fileCount'
      | 'partSizeBytes'
      | 'partCount'
      | 'completedParts'
      | 'providerUploadId'
      | 'status'
      | 'resultEtag'
      | 'expiresAt'
      | 'completedAt'
    >,
  ): Promise<DownloadUploadRecord | null>
  listUnfiled(now: number, limit: number): Promise<Array<ArchivedFile & { uploadId: string }>>
  infoHashesOf(files: ReadonlyArray<{ storageId: string; objectKey: string }>): Promise<string[]>
  deferFiling(uploadId: string, retryAt: number): Promise<void>
}

export interface AgentTaskAssignment {
  type: 'task.assign'
  downloadId: string
  storageId: string
  uploadToken: string
  manifestUrl: string
  uploadChallengeUrl: string
  uploadBaseUrl: string
  resource: {
    sourceType: CreateDownloadInput['sourceType']
    uri: string
    title?: string
  }
  stream?: { fileIdx: number }
  hashReportsUrl?: string
  acceptsTags: true
  issuedAt: number
}

export interface DownloaderHubStatus {
  online: boolean
  connectionCount: number
  connectedAt: string | null
  lastSeenAt: string | null
  agentVersion: string | null
}

export type LanNodeRpcResult =
  | { ok: true; result: unknown }
  | { ok: false; reason: 'offline' | 'timeout' | 'rpc-error'; message?: string }

export interface DownloaderHubGateway {
  getStatus(downloaderId: string): Promise<DownloaderHubStatus>
  callNode(
    downloaderId: string,
    downloadId: string | null,
    calls: readonly NodeRpcCall[],
    timeoutMs?: number,
  ): Promise<NodeRpcAnswer>
  callLanNode(
    downloaderId: string,
    method: 'airtrove.lanPrefetch' | 'airtrove.lanCacheStatus' | 'airtrove.lanPrefetchCancel',
    params: readonly unknown[],
    timeoutMs?: number,
  ): Promise<LanNodeRpcResult>
  assignTask(downloaderId: string, assignment: AgentTaskAssignment): Promise<{ delivered: boolean; queued: boolean }>
  cancelTask(downloaderId: string, downloadId: string, reason?: string): Promise<{ delivered: boolean }>
  abortTask(downloaderId: string, downloadId: string, reason?: string): Promise<{ delivered: boolean }>
  pauseTask(downloaderId: string, downloadId: string): Promise<{ delivered: boolean }>
  getStreamLayout(downloaderId: string, downloadId: string): Promise<StreamLayout | null>
  lookUpTorrentFile(downloaderId: string, downloadId: string, file: TorrentLookUp): Promise<boolean>
  waitForPiece(downloaderId: string, input: StreamPieceWait): Promise<StreamPieceWaitResult>
  pieceStored(downloaderId: string, downloadId: string, piece: number): Promise<void>
  releaseStream(downloaderId: string, downloadId: string): Promise<void>
  closeSessions(downloaderId: string, keyThumbprint?: string): Promise<void>
}

export interface StreamPieceWait {
  downloadId: string
  readerId?: string
  fileIdx: number
  offset: number
  length?: number
  piece: number
  timeoutMs: number
}

export type StreamPieceWaitResult = 'stored' | 'timeout' | 'offline' | 'released'

export interface Acquisition {
  downloadsRepo: DownloadsRepo
  downloadUploadsRepo?: DownloadUploadsRepo
  downloadersRepo: DownloadersRepo
  downloaderHub?: DownloaderHubGateway
  downloaderGateways: Record<DownloaderKind, DownloaderGateway>
  nodeProofVerifier: NodeProofVerifier
  hostedUsageRepo?: HostedUsageRepo
  indexersRepo: IndexersRepo
  indexerChecksRepo?: IndexerChecksRepo
  indexerGateways: Record<IndexerKind, IndexerGateway>
  releaseSearchesRepo: ReleaseSearchesRepo
  shareTransfersRepo?: ShareTransfersRepo
}

export interface DownloadSourceFile {
  body: ReadableStream<Uint8Array>
  contentType: string | null
  contentLength: number | null
  filename: string | null
}

export interface DownloadSourceContentGateway {
  torrent(uri: string): Promise<Uint8Array<ArrayBuffer>>
  file(uri: string): Promise<DownloadSourceFile>
  resolveTorrentLink(uri: string): Promise<ResolvedDownloadSource>
}

export interface StreamBuffer {
  putPiece(downloadId: string, piece: number, body: ReadableStream<Uint8Array>, length: number): Promise<void>
  readPiece(
    downloadId: string,
    piece: number,
    slice: { offset: number; length: number },
  ): Promise<ReadableStream<Uint8Array> | null>
  hasPiece(downloadId: string, piece: number): Promise<boolean>
  deleteDownload(downloadId: string): Promise<void>
}

export interface WantedSong {
  songKey: string
  albumKey: string | null
  albumExternalIds?: MusicExternalId[]
  releaseMbid?: string | null
  originalTrack?: { platform: string; trackId: string }
  albumTitle?: string | null
  title: string
  artists: string[]
  lengthMs: number | null
  disambiguation: string | null
  recordingMbid?: string | null
}

export interface DownloadActor {
  userId: string
  isAdmin: boolean
}

export interface DownloadRequestView {
  id: string
  kind: RequestKind
  mediaKey: string
  seasonNumber: number | null
  requestedByUserId: string
  requesterName: string
  display: { title: string; year: string | null; imageUrl: string | null }
}

export interface DownloadWorkSource {
  id: string
  resourceKey: string
  name: string
  label: DownloadWorkLabel | null
  request: Pick<DownloadRequestView, 'mediaKey' | 'seasonNumber' | 'display'> | null
}

export interface TaskViews {
  listByDownloads(downloadIds: readonly string[]): Promise<DownloadRequestView[]>
  releaseGrade(kind: RequestKind, title: string): string | null
  worksOf(downloads: readonly DownloadWorkSource[]): Promise<Map<string, DownloadWork>>
}

export type DownloadRefusal = 'forbidden' | 'season-mismatch' | 'not-fulfillable'

export class RequestRefusedDownloadError extends Error {
  constructor(
    readonly refusal: DownloadRefusal,
    message: string,
  ) {
    super(message)
    this.name = 'RequestRefusedDownloadError'
  }
}
