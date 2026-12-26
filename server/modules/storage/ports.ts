import type { ByteRange } from '@server/kernel/byte-range'
import type { HashType } from '@server/kernel/domain/hash-set'
import { ResourceConflictError } from '@server/kernel/errors'
import type { FailureStreaks } from '@server/kernel/health'
import type { Leases, SecretSealer, SiteSettings } from '@server/modules/platform'
import type { CookieCloudConfig, CookieCloudSessions } from '@shared/settings'
import type { HealthStatus } from '@shared/types/common'
import type {
  DeviceDriveKind,
  DownloadUploadPartGrant,
  StorageCredentialsInput,
  StorageDirectories,
  StorageKind,
  StorageScanFileMedia,
} from '@shared/types/storage'

export interface StorageOptions {
  forcePathStyle: boolean
  directories?: StorageDirectories
  folderPath?: string
  cookieCloud?: boolean
}

export interface StorageConfig {
  kind: StorageKind
  endpoint: string
  bucket: string
  region: string
  prefix: string | null
  credentials: StorageCredentialsInput & {
    driveSession?: string
    shareSession?: string
    authMode?: 'open' | 'web'
  }
  options: StorageOptions
  session?: StorageSession
  uploadState?: {
    storageId: string
    seal(value: unknown): Promise<string>
    open(sealed: string): Promise<unknown>
  }
}

export interface StorageSession {
  accessToken(): Promise<string>
  invalidate(): void
  lease?(validForMs: number): Promise<{ accessToken: string; expiresAt: number }>
}

export interface ZpanOAuthClient {
  clientId: string
  clientSecret: string
}

export type ZpanTokens = StorageOAuthTokens

interface StorageOAuthTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

export interface ZpanOAuth {
  register(endpoint: string, redirectUri: string): Promise<ZpanOAuthClient>
  authorizationUrl(
    endpoint: string,
    input: { client: ZpanOAuthClient; redirectUri: string; state: string; codeChallenge: string },
  ): Promise<string>
  redeemCode(
    endpoint: string,
    input: { client: ZpanOAuthClient; code: string; redirectUri: string; codeVerifier: string },
  ): Promise<ZpanTokens>
  refresh(endpoint: string, input: { client: ZpanOAuthClient; refreshToken: string }): Promise<ZpanTokens>
}

export class ZpanOAuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ZpanOAuthError'
  }
}

export class ZpanGrantError extends ZpanOAuthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'ZpanGrantError'
  }
}

export interface GoogleDriveGrant {
  refreshToken: string
  account: string | null
}

export interface GoogleDriveOAuth {
  authorizationUrl(input: { clientId: string; redirectUri: string; state: string; codeChallenge: string }): string
  redeemCode(input: {
    clientId: string
    clientSecret: string
    code: string
    redirectUri: string
    codeVerifier: string
  }): Promise<GoogleDriveGrant>
}

export class GoogleDriveOAuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'GoogleDriveOAuthError'
  }
}

export interface OneDriveGrant {
  refreshToken: string
  account: string | null
}

export interface OneDriveOAuth {
  authorizationUrl(input: {
    tenantId: string
    clientId: string
    redirectUri: string
    state: string
    codeChallenge: string
  }): string
  redeemCode(input: {
    tenantId: string
    clientId: string
    clientSecret: string | null
    code: string
    redirectUri: string
    codeVerifier: string
  }): Promise<OneDriveGrant>
}

export class OneDriveOAuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'OneDriveOAuthError'
  }
}

export interface AliyunDriveClient {
  clientId: string
  clientSecret: string
}

export interface AliyunDriveTokens {
  accessToken: string
  refreshToken: string
  expiresAt: number
}

export interface AliyunDriveOAuth {
  authorizationUrl(input: { clientId: string; redirectUri: string; state: string }): string
  redeemCode(input: {
    client: AliyunDriveClient
    code: string
    redirectUri: string
  }): Promise<AliyunDriveTokens & { account: string | null }>
  refresh(input: { client: AliyunDriveClient; refreshToken: string }): Promise<AliyunDriveTokens>
}

export interface AliyunDriveRelayConnection {
  relay: string
}

export type AliyunDriveConnection = AliyunDriveClient | AliyunDriveRelayConnection

export type AliyunDriveScanStatus = 'waiting' | 'scanned' | 'confirmed' | 'expired'

export interface AliyunDriveRelay {
  startScan(relay: string): Promise<{ qrCodeUrl: string; sid: string }>
  scanStatus(sid: string): Promise<AliyunDriveScanStatus>
  redeemScan(input: { relay: string; sid: string }): Promise<AliyunDriveTokens & { account: string | null }>
  refresh(input: { relay: string; refreshToken: string }): Promise<AliyunDriveTokens>
}

export class AliyunDriveOAuthError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AliyunDriveOAuthError'
  }
}

export class AliyunDriveGrantError extends AliyunDriveOAuthError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'AliyunDriveGrantError'
  }
}

export interface StorageRecord {
  id: string
  name: string
  kind: StorageKind
  endpoint: string
  bucket: string
  region: string
  prefix: string | null
  capacityBytes: number | null
  credentialsEncrypted: string
  options: StorageOptions
  isDefault: boolean
  isEnabled: boolean
  healthStatus: HealthStatus
  healthMessage: string | null
  healthCheckedAt: number | null
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

export interface StorageHealthPatch {
  status: 'online' | 'offline'
  message: string
  checkedAt: number
}

export interface CreateStorageRecordInput {
  id: string
  name: string
  kind: StorageKind
  endpoint: string
  bucket: string
  region: string
  prefix: string | null
  capacityBytes: number | null
  credentialsEncrypted: string
  options: StorageOptions
  isDefault: boolean
  isEnabled: boolean
  createdAt: number
  updatedAt: number
}

export interface UpdateStorageRecordInput {
  name: string
  endpoint: string
  bucket: string
  region: string
  prefix: string | null
  capacityBytes: number | null
  credentialsEncrypted?: string
  options: StorageOptions
  isDefault: boolean
  isEnabled: boolean
}

export interface StoragesRepo extends FailureStreaks {
  list(input: { page: number; pageSize: number }): Promise<{ items: StorageRecord[]; total: number }>
  listEnabled(): Promise<StorageRecord[]>
  get(id: string): Promise<StorageRecord | null>
  getEnabled(id: string): Promise<StorageRecord | null>
  getDefault(): Promise<StorageRecord | null>
  create(record: CreateStorageRecordInput): Promise<StorageRecord>
  update(id: string, expectedUpdatedAt: number, input: UpdateStorageRecordInput): Promise<StorageRecord | null>
  softDelete(id: string, expectedUpdatedAt?: number): Promise<boolean>
  setHealth(id: string, health: StorageHealthPatch): Promise<StorageRecord | null>
  saveCredentials(id: string, credentialsEncrypted: string, expectedEncrypted: string): Promise<boolean>
}

export interface DriveHashes {
  md5?: string
  sha1?: string
  sha256?: string
  gcid?: string
  prefixSha1?: string
  prefixMd5?: string
  partMd5?: string[]
  partSizeBytes?: number
  proof?: { key: string; sha1: string } | { key: string; codes: [string, string] }
}

export class DriveProofRequired extends Error {
  constructor(
    readonly key: string,
    readonly start: number,
    readonly end: number,
    readonly secondStart?: number,
  ) {
    super('The drive requires an additional file proof.')
  }
}

export class PlaybackRefusedError extends ResourceConflictError {
  constructor() {
    super(
      "This UC account can't play this file outside UC. UC may still be preparing a version that can: try again in a few minutes.",
    )
    this.name = 'PlaybackRefusedError'
  }
}

export interface DigestRequest {
  algorithms: readonly Exclude<keyof DriveHashes, 'proof' | 'partSizeBytes'>[]
  /** [spec: cloud-drives/guangya-md5-reuse] */
  confirmOnly?: readonly ContentDigest['algorithm'][]
  partSizeBytes?: number
  /** [spec: cloud-drives/instant] */
  listsContentDigests?: boolean
}

export interface CreateMultipartUploadInput {
  digests?: DriveHashes
  objectKey: string
  fileName: string
  totalBytes: number
  partSizeBytes: number
  contentType?: string | null
  contentHash?: { sha1: string; proof: string; seed: string }
}

export interface CreateMultipartUploadResult {
  providerUploadId: string
  partSizeBytes?: number
  partCount?: number
  initialParts?: DownloadUploadPartGrant[]
  uploadedParts?: Array<{ partNumber: number; etag: string }>
  instant?: boolean
  isUnproven?: true
  resultEtag?: string | null
  expiresAt?: number
}

export interface PresignUploadPartInput {
  objectKey: string
  providerUploadId: string
  partNumber: number
  partSizeBytes: number
  totalBytes: number
  expiresInSeconds: number
}

export interface ContentDigest {
  algorithm: 'md5' | 'sha1' | 'sha256' | 'gcid'
  value: string
}

export interface ShareFile {
  id: string
  path: string
  sizeBytes: number
  revision?: string
  digests?: ContentDigest[]
}

export type CopyProgress =
  | { phase: 'saving'; at?: number; refused?: true }
  | { phase: 'saved' | 'verified'; id: string }

export interface ShareInput {
  url: string
  passcode?: string
}
export interface ShareDigestsInput extends ShareInput {
  files: ShareFile[]
}
export interface TransferShareInput extends ShareInput {
  source: ShareFile
  targetKey: string
  previous?: CopyProgress
  checkpoint: (next: CopyProgress) => Promise<void>
}

export type ReadRange = (range: ByteRange, signal: AbortSignal) => Promise<Uint8Array | null>

export interface ContentToProve {
  sizeBytes: number
  sha1: string
  read: ReadRange
  signal: AbortSignal
}

export type FileToRemove = { objectKey: string } & ({ fileId: string } | { sizeBytes: number })

export interface StorageGateway {
  deviceAuth?: DriveDeviceAuth
  authorizeApplication?(clientId: string, clientSecret: string): Promise<{ accessToken: string; expiresAt: number }>
  listShareFiles?(config: StorageConfig, input: ShareInput): Promise<ShareFile[]>
  /** [spec: requests/share-digest-trust] */
  readonly shareDigests?: readonly ContentDigest['algorithm'][]
  /** [spec: requests/share-digest-trust] */
  readShareDigests?(config: StorageConfig, input: ShareDigestsInput): Promise<ShareFile[]>
  /** [spec: downloads/hash-cache/shares/share-keys] */
  readonly lookupDigests?: readonly ContentDigest['algorithm'][]
  /** [spec: downloads/hash-cache/look-ups/landing-checked] */
  readShareRanges?(
    config: StorageConfig,
    input: ShareInput & { file: ShareFile; ranges: readonly ByteRange[]; signal?: AbortSignal },
  ): Promise<(Uint8Array | null)[]>
  transferShare?(config: StorageConfig, input: TransferShareInput): Promise<void>
  readonly uploadMode?: 'content_range' | 'sequential'
  needsPartHashState?(config: StorageConfig): boolean
  readonly digests?: DigestRequest
  readonly rangeProof?: true
  /** [spec: downloads/hash-cache/shares/share-looked-up] */
  lookedUpHashes?(config: StorageConfig): readonly HashType[] | null
  /** [spec: downloads/hash-cache/shares/sign-in-without-look-ups] */
  signInTakesLookedUpHashes?(credentials: StorageConfig['credentials']): boolean
  /** [spec: downloads/hash-cache/look-ups/spot-check-answered] */
  proveContent?(config: StorageConfig, input: ContentToProve): Promise<CreateMultipartUploadInput['contentHash'] | null>
  /** [spec: downloads/hash-cache/look-ups/landing-undone] */
  removeFile?(config: StorageConfig, file: FileToRemove): Promise<void>
  readonly relayPart?: (
    config: StorageConfig,
    input: {
      objectKey: string
      providerUploadId: string
      partNumber: number
      size: number
      body: ReadableStream<Uint8Array>
    },
  ) => Promise<string>
  rapidUploadSeed?(accessToken: string): string
  probe(config: StorageConfig): Promise<void>
  createMultipartUpload(config: StorageConfig, input: CreateMultipartUploadInput): Promise<CreateMultipartUploadResult>
  presignUploadPart(config: StorageConfig, input: PresignUploadPartInput): Promise<DownloadUploadPartGrant>
  presignUploadParts?(
    config: StorageConfig,
    input: Omit<PresignUploadPartInput, 'partNumber'> & { partNumbers: number[]; sha1States?: string[] },
  ): Promise<DownloadUploadPartGrant[]>
  completeMultipartUpload(
    config: StorageConfig,
    input: { objectKey: string; providerUploadId: string; parts: Array<{ partNumber: number; etag: string }> },
  ): Promise<{ etag: string | null }>
  abortMultipartUpload(config: StorageConfig, input: { objectKey: string; providerUploadId: string }): Promise<void>
  listUploadedParts?(
    config: StorageConfig,
    input: { objectKey: string; providerUploadId: string },
  ): Promise<Array<{ partNumber: number; etag: string }> | null>
  createDownloadLink?(config: StorageConfig, input: { objectKey: string; expiresInSeconds: number }): Promise<string>
  createDownloadRequest?(config: StorageConfig, input: { objectKey: string }): Promise<StoredFileRequest>
  createRawDownloadRequest?(config: StorageConfig, input: { objectKey: string }): Promise<StoredFileRequest>
  listFiles(
    config: StorageConfig,
    input: { path: string; cursor: string | null; checkpoint?: string },
  ): Promise<StoredFilePage>
  startChanges?(config: StorageConfig, root: string): Promise<string>
  readChanges?(config: StorageConfig, root: string, checkpoint: string): Promise<StorageChanges | null>
  listFolders?(config: StorageConfig, input: { parent: string }): Promise<StorageFolder[]>
  locateUpload(config: StorageConfig, objectKey: string): Promise<string | null>
  readQuota?(config: StorageConfig): Promise<{
    totalBytes: number
    usedBytes: number
    account?: { name?: string | null; tier?: string | null } | null
  } | null>
}

export interface StorageFolder {
  name: string
  locator: string
}

export interface StoredFile {
  key: string
  objectId?: string
  name: string
  sizeBytes: number
  revision?: string
  media?: StorageScanFileMedia
}

export type StorageChange =
  | { id: string; removed: true }
  | { id: string; removed: false; parentId: string; name: string; folder: boolean; file?: StoredFile }

export interface StorageChanges {
  checkpoint: string
  changes: StorageChange[]
}

export interface StoredFileRequest {
  url: string
  headers: Record<string, string>
  getOnly?: boolean
  hls?: { domains: string[] }
}

export type StoredFileAccess =
  | { kind: 'redirect'; location: string }
  | { kind: 'proxy'; request: StoredFileRequest }
  | { kind: 'hls'; request: StoredFileRequest }

export interface StoredFileAccessCache {
  get(key: string): Promise<StoredFileAccess | null>
  put(key: string, access: StoredFileAccess, ttlSeconds: number): Promise<void>
}

export interface StoredFileProxy {
  fetch(
    request: StoredFileRequest,
    input: {
      method: 'GET' | 'HEAD'
      range?: string
      conditions?: Record<string, string>
      signal?: AbortSignal
    },
  ): Promise<Response>
}

export interface StoredFilePage {
  files: StoredFile[]
  folders?: { id: string; path: string }[]
  cursor: string | null
  pendingFolders?: number
  currentFolder?: string
  foldersVisited?: number
}

export interface DriveDeviceClient {
  appKey?: string
  redirectUri?: string
  kind: DeviceDriveKind
  clientId: string
  clientSecret?: string
}

export interface DriveDeviceCode {
  clientDeviceId?: string
  deviceId?: string
  clientId?: string
  deadline?: number
  deviceCode: string
  challenge?: { verifier: string; time: number; sign: string }
}
export interface DriveDeviceAuth {
  importTokens?(client: DriveDeviceClient, accessToken: string, refreshToken: string): Promise<StorageOAuthTokens>
  start(client: DriveDeviceClient): Promise<{
    state: DriveDeviceCode
    qrText?: string
    userCode?: string
    verificationUrl?: string
    interval: number
    expiresIn: number
  }>
  check(client: DriveDeviceClient, state: DriveDeviceCode): Promise<'waiting' | 'scanned' | StorageOAuthTokens>
  refresh(client: DriveDeviceClient, refreshToken: string): Promise<StorageOAuthTokens>
}

export type CookieCloudErrorReason = 'config' | 'unavailable' | 'not_found' | 'decryption' | 'invalid'

export class CookieCloudError extends Error {
  constructor(
    readonly reason: CookieCloudErrorReason,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'CookieCloudError'
  }
}

export interface CookieCloudClient {
  fetchSessions(config: CookieCloudConfig, now?: number): Promise<CookieCloudSessions>
}

export interface StorageDeps {
  storagesRepo?: StoragesRepo
  storageGateways?: Partial<Record<StorageKind, StorageGateway>>
  storedFileAccessCache?: StoredFileAccessCache
  cookieCloud?: CookieCloudClient
  zpanOAuth?: ZpanOAuth
  googleDriveOAuth?: GoogleDriveOAuth
  oneDriveOAuth?: OneDriveOAuth
  aliyunDriveOAuth?: AliyunDriveOAuth
  aliyunDriveRelay?: AliyunDriveRelay
  leases: Leases
  siteSettings: SiteSettings
  secretSealer?: SecretSealer
}

export interface Storage {
  storagesRepo: StoragesRepo
  storageGateways: Partial<Record<StorageKind, StorageGateway>>
  storedFileProxy: StoredFileProxy
  storedFileAccessCache: StoredFileAccessCache
  cookieCloud: CookieCloudClient
  secretSealer: SecretSealer
}
