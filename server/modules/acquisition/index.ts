export type { DownloadStatus } from '../../../shared/downloads'
export type { FailureStreaks } from '../../kernel/health'
export {
  availabilityState,
  compareFileQuality,
  downloadEpisodes,
  downloadHoldsSeason,
  downloadProgress,
  IN_FLIGHT_DOWNLOAD_STATUSES,
  isStreamableNow,
  mayOpenDownload,
  type TorrentFile,
  type Viewer,
} from './domain/availability'
export type { TorrentLookUp } from './domain/checked-pieces'
export type { DownloadRecord } from './domain/download'
export type { StreamFile, StreamLayout } from './domain/download-stream'
export {
  type NodeProgress,
  progressOfNotification,
  progressOfTaskProgress,
  progressPatch,
} from './domain/node-progress'
export { type NodeRpcAnswer, type NodeRpcCall, PendingNodeCalls } from './domain/node-rpc'
export { nodeFailureOutcome, progressState } from './domain/node-task-events'
export { performingCredits } from './domain/placeholder-artists'
export { credentialsSecret, respondWithStream, streamError, viewer } from './http/download-streams'
export { createdDownload, downloadProblem, downloadRepresentation, publicDownloadError } from './http/downloads'
export { ingestAttemptProblem } from './http/ingest-attempts'
export { localDownloadRepresentation } from './http/local-downloads'
export {
  downloaderRoutes,
  downloadRoutes,
  downloadStreamRoutes,
  downloadUploadRoutes,
  indexerRoutes,
  lanCacheRoutes,
  publicDownloaderSessionRoutes,
  publicLocalDownloadRoutes,
  streamPieceRoutes,
  torrentRoutes,
} from './http/routes'
export {
  type AgentTaskAssignment,
  type DownloadActor,
  type DownloaderHubStatus,
  type DownloaderNodePresence,
  type DownloadWorkSource,
  type FulfilmentSearchOutcome,
  IndexerNotConfiguredError,
  IndexerSearchError,
  type LanNodeRpcResult,
  NoDownloaderSetUpError,
  RequestRefusedDownloadError,
  ShareIndexersNotConfiguredError,
  StorageFullError,
  type StreamPieceWait,
  type StreamPieceWaitResult,
  type TaskViews,
  type WantedSong,
} from './ports'
export {
  claimHostedTask,
  ON_NODE_STATUSES,
  requeueNodeDownloads,
  taskAssignment,
  withdrawHostedDownload,
} from './usecases/agent-dispatch'
export { sealStoredCredentials } from './usecases/credential-sealing'
export type { Deps as AcquisitionDeps } from './usecases/deps'
export {
  downloadArchived,
  downloadCompleted,
  downloaderConnected,
  downloadFailed,
  downloadFailedOf,
} from './usecases/download-events'
export {
  issueTorrentResourceRef,
  resolveTorrentLinkMagnet,
  resolveTorrentResourceRef,
  torrentDownloadUrl,
} from './usecases/download-resource-ref'
export { hasDownloaderSetUp, isDownloaderSetUp, rerouteQueuedDownloads } from './usecases/download-routing'
export {
  type DownloadStream,
  DownloadStreamError,
  HTTP_RELEASE_REF_PREFIX,
  listStreamableFiles,
  openDownloadStream,
  STREAM_READAHEAD_BYTES,
  type StreamTiming,
  startStreamingDownload,
} from './usecases/download-streams'
export { countedDownloadNodes, followLicense, ManagedDownloaderError, recordNodePresence } from './usecases/downloaders'
export {
  cancelDownload,
  cancelDownloadsOfRequest,
  cancelLongPausedDownloads,
  createDownload,
  type DownloadReconciliationMessage,
  downloadOverview,
  forgetMember,
  forgetRequester,
  processDownloadReconciliation,
  recoverDownloadReconciliations,
  resumeDownload,
  suspendDownload,
} from './usecases/downloads'
export { meterHostedTraffic } from './usecases/hosted-usage'
export { countedIndexers, probeEnabledIndexers, type SearchPages, searchIndexersInPriority } from './usecases/indexers'
export {
  type IngestDestination,
  ingestCapabilities,
  listIngestDestinations,
  lookedUpShareSources,
  shareSearchScope,
} from './usecases/ingest-capabilities'
export { createBookAcquisitionKind } from './usecases/kinds/book'
export type { AcquisitionKind, AcquisitionKindDeps, SearchPlan, TitleCardRead } from './usecases/kinds/kind'
export { createMusicAcquisitionKind, songSearchPlan, wantedRecording } from './usecases/kinds/music'
export { createVideoAcquisitionKind, type VideoAcquisitionKind } from './usecases/kinds/video'
export { createLanPlaybackResolver } from './usecases/lan-playback'
export { resetLiveEventThrottle } from './usecases/live-events'
export { lookedUpHashesTried, savedFileRejected } from './usecases/looked-up-copy'
export { getNodeTask, listNodeTasks } from './usecases/node-tasks'
export {
  findListedRelease,
  IngestAttemptFailedError,
  IngestMethodUnavailableError,
  ingestChosenShare,
  ingestShare,
  listRequestIngestAttempts,
  requestOfFiledTransfer,
  type ShareIngestInput,
  type ShareIngestResult,
} from './usecases/share-ingest'
export { sealStoredSharePasscodes } from './usecases/share-passcode-sealing'
export {
  ShareTransferError,
  ShareTransferPartialError,
  ShareTransferUnavailableError,
  transferShareRelease,
} from './usecases/share-transfer'
export { assertStorageHasRoom, pickTargetStorage } from './usecases/storage-routing'
export { lookUpTorrentFile, planTorrentLookUps } from './usecases/torrent-lookup'
export { refileUnfiledUploads } from './usecases/unfiled-uploads'
