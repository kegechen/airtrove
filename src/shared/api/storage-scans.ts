import type {
  Paged,
  StorageScan,
  StorageScanFile,
  StorageScanFileCandidate,
  StorageScanFileMatchInput,
  StorageUsageReport,
} from '@shared/types/library'
import { apiRequest, jsonBody, query } from './client'

export async function listStorageScans(input: { page: number; pageSize: number }): Promise<StorageScan[]> {
  const result = await apiRequest<{ items: StorageScan[] }>(
    `/api/storage-scans${query(input)}`,
    'Failed to load storage scans.',
  )
  return result.items
}

export function createStorageScan(input: { storageId: string; mode?: StorageScan['mode'] }) {
  return apiRequest<StorageScan>('/api/storage-scans', 'Failed to start the scan.', jsonBody(input))
}

export function cancelStorageScan(scanId: string) {
  return apiRequest<void>(`/api/storage-scans/${encodeURIComponent(scanId)}`, 'Failed to cancel the scan.', {
    method: 'DELETE',
  })
}

export type UnidentifiedFilesPage = Paged<StorageScanFile> & { countsByStorage: Record<string, number> }

export function listUnidentifiedFiles(input: {
  storageId?: string
  page: number
  pageSize?: number
}): Promise<UnidentifiedFilesPage> {
  return apiRequest<UnidentifiedFilesPage>(
    `/api/storage-scan-files${query({ storageId: input.storageId, page: input.page, pageSize: input.pageSize ?? 50 })}`,
    'Failed to load the unidentified files.',
  )
}

export async function listScanFileCandidates(fileId: string): Promise<StorageScanFileCandidate[]> {
  const result = await apiRequest<{ items: StorageScanFileCandidate[] }>(
    `/api/storage-scan-files/${encodeURIComponent(fileId)}/candidates`,
    'Failed to load the guesses.',
  )
  return result.items
}

export function matchScanFile(fileId: string, match: StorageScanFileMatchInput) {
  return apiRequest<StorageScanFile>(
    `/api/storage-scan-files/${encodeURIComponent(fileId)}/match`,
    'Failed to match the file.',
    { method: 'PUT', body: JSON.stringify(match) },
  )
}

export function skipScanFile(fileId: string) {
  return apiRequest<StorageScanFile>(
    `/api/storage-scan-files/${encodeURIComponent(fileId)}/skip`,
    'Failed to skip the file.',
    { method: 'PUT' },
  )
}

export function getStorageUsage() {
  return apiRequest<StorageUsageReport>('/api/storage-usage', 'Failed to load storage usage.')
}
