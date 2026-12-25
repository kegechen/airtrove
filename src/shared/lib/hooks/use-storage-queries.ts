import type { StorageScan, StorageScanFileMatchInput } from '@shared/types/library'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef } from 'react'
import {
  getCookieCloud,
  getStorageRouting,
  getStorageUsage,
  listIngestDestinations,
  listScanFileCandidates,
  listStorageChoices,
  listStorageScans,
  listStorages,
  listUnidentifiedFiles,
  matchScanFile,
  nextPage,
  searchBooks,
  searchMusicAlbums,
  skipScanFile,
} from '@/shared/api'
import { isLiveConnected } from '@/shared/lib/live'
import { queryKeys } from '@/shared/lib/query-keys'

export function useStorages() {
  return useQuery({
    queryKey: queryKeys.storages,
    queryFn: async () => (await listStorages()).items,
  })
}

export function useStorageRouting() {
  return useQuery({
    queryKey: queryKeys.storageRouting,
    queryFn: getStorageRouting,
  })
}

export function useCookieCloud(enabled = true) {
  return useQuery({
    queryKey: queryKeys.cookieCloud,
    queryFn: getCookieCloud,
    enabled,
  })
}

export function useStorageChoices() {
  return useQuery({
    queryKey: queryKeys.storageChoices,
    queryFn: async () => (await listStorageChoices()).items,
  })
}

// [spec: requests/manual-ingest-methods]
export function useIngestDestinations(enabled: boolean) {
  return useQuery({
    queryKey: queryKeys.ingestDestinations,
    queryFn: listIngestDestinations,
    enabled,
  })
}

export function isScanning(scan: StorageScan) {
  return scan.status === 'queued' || scan.status === 'running'
}

export function useStorageScans() {
  const queryClient = useQueryClient()
  const scans = useQuery({
    queryKey: queryKeys.storageScans,
    queryFn: () => listStorageScans({ page: 1, pageSize: 50 }),
    staleTime: 0,
    refetchInterval: (query) => (query.state.data?.some(isScanning) ? (isLiveConnected() ? 15_000 : 3000) : false),
  })
  const previous = useRef(scans.data)
  useEffect(() => {
    const before = previous.current
    previous.current = scans.data
    if (!before || !scans.data) return
    const active = new Set(scans.data.filter(isScanning).map((scan) => scan.id))
    const known = new Set(before.map((scan) => scan.id))
    const stopped = before.some((scan) => isScanning(scan) && !active.has(scan.id))
    const finishedBetweenReads = scans.data.some((scan) => !isScanning(scan) && !known.has(scan.id))
    if (stopped || finishedBetweenReads) {
      void queryClient.invalidateQueries({ queryKey: queryKeys.scanFiles.root })
      void queryClient.invalidateQueries({ queryKey: queryKeys.storageUsage })
    }
  }, [scans.data, queryClient])
  return scans
}

export function useStorageUsage() {
  return useQuery({ queryKey: queryKeys.storageUsage, queryFn: getStorageUsage })
}

export function useUnidentifiedFiles(storageId?: string) {
  return useInfiniteQuery({
    queryKey: queryKeys.scanFiles.list(storageId),
    queryFn: ({ pageParam }) => listUnidentifiedFiles({ storageId, page: pageParam }),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    refetchOnWindowFocus: true,
  })
}

export function useUnidentifiedCounts() {
  return useQuery({
    queryKey: queryKeys.scanFiles.counts,
    queryFn: async () => (await listUnidentifiedFiles({ page: 1, pageSize: 1 })).countsByStorage,
    refetchOnWindowFocus: true,
  })
}

export function useScanFileCandidates(fileId: string | null) {
  return useQuery({
    queryKey: queryKeys.scanFiles.candidates(fileId ?? ''),
    queryFn: () => listScanFileCandidates(fileId ?? ''),
    enabled: fileId !== null,
    staleTime: 5 * 60_000,
  })
}

export function useScanMatchSearch(kind: 'album' | 'book', query: string | null) {
  return useQuery({
    queryKey: queryKeys.scanFiles.search(kind, query ?? ''),
    queryFn: async () =>
      kind === 'album'
        ? (await searchMusicAlbums({ query: query ?? '', page: 1, pageSize: 12 })).results
        : (await searchBooks({ query: query ?? '', page: 1, pageSize: 12 })).results,
    enabled: query !== null,
    staleTime: 5 * 60_000,
  })
}

export function useInvalidateScanMatchQueries() {
  const queryClient = useQueryClient()
  return () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.scanFiles.root }),
      queryClient.invalidateQueries({ queryKey: queryKeys.storageUsage }),
      queryClient.invalidateQueries({ queryKey: queryKeys.library.root }),
    ])
}

function useResolveScanFile<TInput, TResult>(mutationFn: (input: TInput) => Promise<TResult>) {
  const invalidate = useInvalidateScanMatchQueries()
  return useMutation({
    mutationFn,
    onSuccess: () => {
      void invalidate()
    },
  })
}

export function useMatchScanFile() {
  return useResolveScanFile((input: { fileId: string; match: StorageScanFileMatchInput }) =>
    matchScanFile(input.fileId, input.match),
  )
}

export function useSkipScanFile() {
  return useResolveScanFile((fileId: string) => skipScanFile(fileId))
}
