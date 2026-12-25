export interface InstanceSettings {
  site: { origin: string | null; source: 'environment' | 'setting' | null }
  mail: { available: boolean; from: string | null }
  streaming: { available: boolean }
  trakt: { clientId: string | null; configured: boolean }
  stremioLiveStreamLimit: number
  pauseLimitMinutes: number
  lanDirectPlayEnabled?: boolean
  lanDirectPlayIpv4?: boolean
}

export interface LatestRelease {
  version: string
  tagName: string
  url: string
  notes: string | null
  publishedAt: string | null
}

export interface InstanceVersion {
  current: string
  commit: string | null
  updateAvailable: boolean
  latest: LatestRelease | null
  repositoryUrl: string
}

export interface InstanceSettingsPatch {
  siteOrigin?: string
  mailFrom?: string | null
  trakt?: { clientId: string; clientSecret?: string } | null
  stremioLiveStreamLimit?: number
  pauseLimitMinutes?: number
  lanDirectPlayEnabled?: boolean
  lanDirectPlayIpv4?: boolean
}

export const HOSTED_ATTACHMENT_STATUSES = ['pending', 'joined', 'failed'] as const
export type HostedAttachmentStatus = (typeof HOSTED_ATTACHMENT_STATUSES)[number]

export interface HostedAttachment {
  attachmentId: string
  status: HostedAttachmentStatus
  error?: string
  nodes?: string[]
  nodesWanted?: number
}

export const HOSTED_QUEUE_REASONS = ['account-limit', 'pool-full'] as const
export type HostedQueueReason = (typeof HOSTED_QUEUE_REASONS)[number]

export type HostedTaskClass = 'direct' | 'torrent'

export const HOSTED_DOWNLOAD_SERVICE = 'hosted_download'
export const HASH_CACHE_SERVICE = 'hash_cache'

export interface InstanceLicense {
  instanceId?: string
  account?: { id: string; name: string }
  services: CloudServiceGrant[]
  license?: {
    id: string
    edition: string
    status: string
    entitlements: string[]
    limits: Record<string, number>
  }
  hostedRefusal?: HostedRefusal
  hostedFailure?: HostedFailure
  manageUrl: string | null
  syncedAt?: string
}

export interface CloudServiceGrant {
  key: string
  limits: Record<string, number>
}

export interface LicenseSync {
  id: string
  syncedAt: string
  license: InstanceLicense
}

export interface InstanceClaim {
  id: string
  userCode: string
  verificationUri: string
  verificationUriComplete: string
  expiresAt: string
}

export const HOSTED_REFUSALS = ['account-required', 'quota-exhausted'] as const
export type HostedRefusal = (typeof HOSTED_REFUSALS)[number]

export const HOSTED_FAILURES = ['cloud-unavailable', 'cloud-unauthorized', 'instance-claimed', 'attach-failed'] as const
export type HostedFailure = (typeof HOSTED_FAILURES)[number]

export interface HashCacheSettings {
  isReporting: boolean
  hitsLeft: number
  earningSuspendedUntil?: string
}

export interface LiveDownloadProgress {
  stage: 'downloading' | 'uploading' | null
  downloadedBytes: number
  storageUploadedBytes: number
  totalBytes: number | null
  downloadBps: number
  storageUploadBps: number
  connections: number | null
  seeders: number | null
}

export type LiveEvent =
  | ({ type: 'download.progress'; id: string } & LiveDownloadProgress)
  | { type: 'download.changed'; id: string }
  | { type: 'request.changed' }
  | { type: 'storage-scan.changed'; id: string }
  | { type: 'downloader.changed'; id: string }
  | { type: 'inbox.changed' }
