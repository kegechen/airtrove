import type { Env } from '@server/env'
import { ResourceConflictError, ResourceNotFoundError, ResourceUnavailableError } from '@server/kernel/errors'
import type { MediaFileRecord } from '@server/modules/library'
import { openRawDownloadTarget, type RawDownloadTarget } from '@server/modules/storage'
import type {
  LanCacheCancelRequest,
  LanCacheCancelResponse,
  LanCacheNodeStatus,
  LanCachePrefetchRequest,
  LanCachePrefetchResponse,
  LanCacheStatusResponse,
} from '@shared/types/acquisition'
import type { Deps } from './deps'
import {
  DEFAULT_LAN_PREFETCH_GRANT_TTL_SECONDS,
  resolveLanPrefetchSecret,
  signLanPrefetchGrant,
  verifyLanPrefetchGrant,
} from './lan-prefetch-grant'

const MAX_PREFETCH_FILES = 200
const LAN_PREFETCH_TIMEOUT_MS = 5_000
const LAN_STATUS_TIMEOUT_MS = 2_500
const LAN_CANCEL_TIMEOUT_MS = 3_000

const LINK_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000
const LINK_RATE_LIMIT_MAX_PER_HOUR = 10
const LINK_RATE_LIMIT_MAX_BUCKETS = 2_000

// Best-effort per-isolate hourly link rate limiter to stop runaway retry loops without D1 writes.
const linkRateBuckets = new Map<string, { count: number; resetAt: number }>()

export class LanPrefetchGrantError extends Error {
  constructor(message = 'The LAN prefetch grant is invalid or expired.') {
    super(message)
    this.name = 'LanPrefetchGrantError'
  }
}

export class LanPrefetchRateLimitError extends Error {
  constructor(message = 'Too many link requests for this file; try again later.') {
    super(message)
    this.name = 'LanPrefetchRateLimitError'
  }
}

function checkAndRecordLinkRate(key: string, nowMs: number): boolean {
  if (linkRateBuckets.size > LINK_RATE_LIMIT_MAX_BUCKETS) {
    for (const [bucketKey, bucket] of linkRateBuckets) {
      if (bucket.resetAt <= nowMs) linkRateBuckets.delete(bucketKey)
    }
    if (linkRateBuckets.size > LINK_RATE_LIMIT_MAX_BUCKETS) {
      const oldest = linkRateBuckets.keys().next().value
      if (oldest !== undefined) linkRateBuckets.delete(oldest)
    }
  }
  const existing = linkRateBuckets.get(key)
  if (!existing || existing.resetAt <= nowMs) {
    if (existing) linkRateBuckets.delete(key)
    linkRateBuckets.set(key, { count: 1, resetAt: nowMs + LINK_RATE_LIMIT_WINDOW_MS })
    return true
  }
  if (existing.count >= LINK_RATE_LIMIT_MAX_PER_HOUR) return false
  existing.count += 1
  return true
}

export function resetLanPrefetchRateLimiterForTest(): void {
  linkRateBuckets.clear()
}

function compareMediaFiles(a: MediaFileRecord, b: MediaFileRecord): number {
  const sa = a.seasonNumber ?? Number.MAX_SAFE_INTEGER
  const sb = b.seasonNumber ?? Number.MAX_SAFE_INTEGER
  if (sa !== sb) return sa - sb
  const ea = a.episodeNumber ?? Number.MAX_SAFE_INTEGER
  const eb = b.episodeNumber ?? Number.MAX_SAFE_INTEGER
  if (ea !== eb) return ea - eb
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0
}

async function resolveTargetFiles(
  deps: Pick<Deps, 'mediaFilesRepo'>,
  input: LanCachePrefetchRequest,
): Promise<{ files: MediaFileRecord[]; totalMatched: number; truncated: boolean }> {
  if ('fileIds' in input) {
    const uniqueIds = [...new Set(input.fileIds.map((id) => id.trim()).filter(Boolean))]
    const loaded = await Promise.all(uniqueIds.slice(0, MAX_PREFETCH_FILES).map((id) => deps.mediaFilesRepo.get(id)))
    const files = loaded.filter((item): item is MediaFileRecord => item !== null)
    return { files, totalMatched: files.length, truncated: uniqueIds.length > MAX_PREFETCH_FILES }
  }
  const all = await deps.mediaFilesRepo.listByTitles(input.mediaType, [input.tmdbId], input.seasonNumber)
  const filtered =
    input.episodeNumber !== undefined ? all.filter((file) => file.episodeNumber === input.episodeNumber) : all
  const sorted = [...filtered].sort(compareMediaFiles)
  return {
    files: sorted.slice(0, MAX_PREFETCH_FILES),
    totalMatched: sorted.length,
    truncated: sorted.length > MAX_PREFETCH_FILES,
  }
}

export async function prefetchToLanCache(
  deps: Pick<Deps, 'downloadersRepo' | 'downloaderHub' | 'mediaFilesRepo'>,
  env: Pick<Env, 'lanPrefetchGrantSecret' | 'downloadResourceRefSecret' | 'settings'>,
  input: LanCachePrefetchRequest,
): Promise<LanCachePrefetchResponse> {
  if (!deps.downloaderHub) {
    throw new ResourceUnavailableError('DownloaderHub is not configured.')
  }

  const enabled = (await deps.downloadersRepo.listEnabled()).filter((record) => record.kind === 'agent')
  const order = env.settings.downloaderOrder ?? []
  const rank = new Map(order.map((id, idx) => [id, idx]))
  enabled.sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER))

  const candidates = input.downloaderId ? enabled.filter((record) => record.id === input.downloaderId) : enabled
  if (candidates.length === 0) {
    throw new ResourceConflictError('No enabled agent download node is available for LAN caching.')
  }

  const { files, totalMatched, truncated } = await resolveTargetFiles(deps, input)
  if (files.length === 0) {
    throw new ResourceNotFoundError('No matching library video files were found to cache.')
  }

  const secret = await resolveLanPrefetchSecret(env)
  const exp = Math.floor(Date.now() / 1000) + DEFAULT_LAN_PREFETCH_GRANT_TTL_SECONDS

  let lastRpcError: string | null = null
  for (const candidate of candidates) {
    const items = await Promise.all(
      files.map(async (file) => ({
        fileId: file.id,
        storageId: file.storageId,
        objectKey: file.key,
        fileName: file.fileName,
        sizeBytes: file.sizeBytes,
        grant: await signLanPrefetchGrant(secret, { downloaderId: candidate.id, fileId: file.id, exp }),
      })),
    )
    const rpc = await deps.downloaderHub.callLanNode(
      candidate.id,
      'airtrove.lanPrefetch',
      [{ items }],
      LAN_PREFETCH_TIMEOUT_MS,
    )
    if (!rpc.ok) {
      if (input.downloaderId) {
        if (rpc.reason === 'offline') {
          throw new ResourceConflictError('The selected download node is offline or does not have LAN direct play enabled.')
        }
        throw new ResourceUnavailableError(rpc.message ?? 'The download node did not answer the prefetch request.')
      }
      if (rpc.reason !== 'offline') {
        lastRpcError = rpc.message ?? 'The download node did not answer the prefetch request.'
      }
      continue
    }
    const raw = (rpc.result && typeof rpc.result === 'object' ? rpc.result : {}) as Record<string, unknown>
    return {
      downloaderId: candidate.id,
      nodeName: candidate.description ?? null,
      totalMatched,
      truncated,
      queued: toNonNegInt(raw.queued),
      skippedCached: toNonNegInt(raw.skippedCached),
      skippedActive: toNonNegInt(raw.skippedActive),
      skippedTooLarge: toNonNegInt(raw.skippedTooLarge),
      skippedUnsupported: toNonNegInt(raw.skippedUnsupported),
    }
  }

  if (lastRpcError) {
    throw new ResourceUnavailableError(lastRpcError)
  }
  throw new ResourceConflictError('No online download node with LAN direct play enabled is available.')
}

export async function getLanCacheStatus(
  deps: Pick<Deps, 'downloadersRepo' | 'downloaderHub'>,
): Promise<LanCacheStatusResponse> {
  const hub = deps.downloaderHub
  if (!hub) return { nodes: [] }
  const enabled = (await deps.downloadersRepo.listEnabled()).filter((record) => record.kind === 'agent')
  const nodes = await Promise.all(
    enabled.map(async (record): Promise<LanCacheNodeStatus> => {
      const rpc = await hub.callLanNode(record.id, 'airtrove.lanCacheStatus', [], LAN_STATUS_TIMEOUT_MS)
      if (!rpc.ok || !rpc.result || typeof rpc.result !== 'object') {
        return {
          downloaderId: record.id,
          nodeName: record.description ?? null,
          online: record.healthStatus === 'online',
          lanServe: false,
          lanUrl: null,
          cacheUsedBytes: 0,
          cacheMaxBytes: 0,
          cachedCount: 0,
          watchCount: 0,
          active: [],
          queued: [],
          recentFailed: [],
        }
      }
      const data = rpc.result as Record<string, unknown>
      const prefetchConcurrency = toNonNegInt(data.prefetchConcurrency)
      const perStorageConcurrency = toNonNegInt(data.perStorageConcurrency)
      return {
        downloaderId: record.id,
        nodeName: record.description ?? null,
        online: true,
        lanServe: true,
        lanUrl: typeof data.lanUrl === 'string' ? data.lanUrl : null,
        cacheUsedBytes: toNonNegInt(data.cacheUsedBytes),
        cacheMaxBytes: toNonNegInt(data.cacheMaxBytes),
        cachedCount: toNonNegInt(data.cachedCount),
        watchCount: toNonNegInt(data.watchCount),
        ...(prefetchConcurrency > 0 ? { prefetchConcurrency } : {}),
        ...(perStorageConcurrency > 0 ? { perStorageConcurrency } : {}),
        active: Array.isArray(data.active) ? (data.active as LanCacheNodeStatus['active']) : [],
        queued: Array.isArray(data.queued) ? (data.queued as LanCacheNodeStatus['queued']) : [],
        recentFailed: Array.isArray(data.recentFailed) ? (data.recentFailed as LanCacheNodeStatus['recentFailed']) : [],
      }
    }),
  )
  return { nodes }
}

export async function cancelLanCachePrefetch(
  deps: Pick<Deps, 'downloadersRepo' | 'downloaderHub'>,
  input: LanCacheCancelRequest,
): Promise<LanCacheCancelResponse> {
  const hub = deps.downloaderHub
  if (!hub) throw new ResourceUnavailableError('DownloaderHub is not configured.')
  const enabled = (await deps.downloadersRepo.listEnabled()).filter((record) => record.kind === 'agent')
  const targets = input.downloaderId ? enabled.filter((record) => record.id === input.downloaderId) : enabled
  let canceledActive = 0
  let canceledQueued = 0
  await Promise.all(
    targets.map(async (record) => {
      const rpc = await hub.callLanNode(
        record.id,
        'airtrove.lanPrefetchCancel',
        [{ fileId: input.fileId ?? '' }],
        LAN_CANCEL_TIMEOUT_MS,
      )
      if (rpc.ok && rpc.result && typeof rpc.result === 'object') {
        const data = rpc.result as Record<string, unknown>
        canceledActive += toNonNegInt(data.canceledActive)
        canceledQueued += toNonNegInt(data.canceledQueued)
      }
    }),
  )
  return { canceledActive, canceledQueued }
}

export async function resolveLanPrefetchLink(
  deps: Pick<Deps, 'mediaFilesRepo' | 'storagesRepo' | 'storageGateways' | 'leases' | 'siteSettings'>,
  env: Pick<Env, 'lanPrefetchGrantSecret' | 'downloadResourceRefSecret' | 'connectorCredentialsSecret'>,
  input: { downloaderId: string; fileId: string; grant: string; nowMs?: number },
): Promise<RawDownloadTarget & { sizeBytes: number }> {
  const nowMs = input.nowMs ?? Date.now()
  const secret = await resolveLanPrefetchSecret(env)
  const valid = await verifyLanPrefetchGrant(secret, input.grant, {
    downloaderId: input.downloaderId,
    fileId: input.fileId,
    nowSec: Math.floor(nowMs / 1000),
  })
  if (!valid) throw new LanPrefetchGrantError()

  if (!checkAndRecordLinkRate(`${input.downloaderId}:${input.fileId}`, nowMs)) {
    throw new LanPrefetchRateLimitError()
  }

  const file = await deps.mediaFilesRepo.get(input.fileId)
  if (!file) {
    throw new ResourceNotFoundError('The requested library video file no longer exists.')
  }

  const target = await openRawDownloadTarget(deps, env.connectorCredentialsSecret, {
    storageId: file.storageId,
    objectKey: file.key,
  })
  return { ...target, sizeBytes: file.sizeBytes }
}

function toNonNegInt(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0
}
