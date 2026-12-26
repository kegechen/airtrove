import { ResourceUpstreamError } from '@server/kernel/errors'
import { DRIVE_REAUTHORIZATION_MESSAGE } from '@shared/types/storage'
import type { ContentDigest, StorageSession, StoredFileRequest } from '../../ports'

export interface DriveEntry {
  id: string
  name: string
  folder: boolean
  sizeBytes: number
  revision?: string
  digest?: ContentDigest
  extra?: unknown
}

export interface DrivePage {
  items: DriveEntry[]
  next: string | null
}

export interface DriveTree {
  rootId: string
  list(parentId: string, cursor: string | null): Promise<DrivePage>
}

export interface DriveShare extends DriveTree {
  save(
    parentId: string,
    files: DriveEntry[],
    destinationId: string,
  ): Promise<void> | Promise<ReadonlyMap<string, string>>
  digests?(file: DriveEntry): Promise<ContentDigest[]>
  source?(file: DriveEntry): Promise<StoredFileRequest>
}

export interface DriveQuota {
  totalBytes: number
  usedBytes: number
  account?: { name?: string | null; tier?: string | null } | null
}

export interface DriveFiles extends DriveTree {
  createFolder(parentId: string, name: string): Promise<string>
  download(file: DriveEntry): Promise<StoredFileRequest>
  downloadRaw?(file: DriveEntry): Promise<StoredFileRequest>
  quota?(): Promise<DriveQuota | null>
  remove?(file: DriveEntry): Promise<void>
}

export interface ManagedFiles extends DriveFiles {
  rename(file: DriveEntry, name: string): Promise<void>
}

export interface DriveClient extends ManagedFiles {
  openShare(input: { code: string; passcode?: string }): Promise<DriveShare>
}

export interface DriveContext {
  credential: string
  shareCredential?: string
  authMode?: 'open' | 'web'
  bucket: string
  session?: StorageSession
  fetch: typeof fetch
}

export type DriveFactory = (context: DriveContext) => DriveClient

const failures = {
  authorization: DRIVE_REAUTHORIZATION_MESSAGE,
  share: 'The share is unavailable or the access code was refused.',
  conflict: 'There is already a different file at this location.',
  rejected: 'The drive refused the operation.',
  unavailable: 'The drive did not respond.',
  invalid: 'The drive returned an invalid response.',
  pending: 'The drive has not yet confirmed the saved files.',
}

export class DriveError extends ResourceUpstreamError {
  constructor(
    readonly reason: keyof typeof failures,
    readonly detail?: string,
    options?: ErrorOptions,
  ) {
    super(detail ? `${failures[reason]} (${detail})` : failures[reason], options)
    this.name = 'DriveError'
  }
}

export class SaveUnconfirmedError extends DriveError {}

export async function saveUnconfirmed<T>(request: Promise<T>): Promise<T> {
  try {
    return await request
  } catch (error) {
    if (error instanceof DriveError) throw new SaveUnconfirmedError(error.reason, error.detail, { cause: error.cause })
    throw error
  }
}
