import type {
  LanCacheCancelRequest,
  LanCacheCancelResponse,
  LanCachePrefetchRequest,
  LanCachePrefetchResponse,
  LanCacheStatusResponse,
} from '@shared/types/acquisition'
import { apiRequest, jsonBody } from './client'

export async function getLanCacheStatus() {
  return apiRequest<LanCacheStatusResponse>('/api/lan-cache/status', 'Failed to load LAN cache status.', {
    method: 'GET',
    cache: 'no-store',
  })
}

export async function prefetchToLanCache(input: LanCachePrefetchRequest) {
  return apiRequest<LanCachePrefetchResponse>(
    '/api/lan-cache/prefetch',
    'Failed to queue LAN cache prefetch.',
    jsonBody(input),
  )
}

export async function cancelLanCachePrefetch(input: LanCacheCancelRequest = {}) {
  return apiRequest<LanCacheCancelResponse>(
    '/api/lan-cache/cancel',
    'Failed to cancel LAN cache prefetch.',
    jsonBody(input),
  )
}
