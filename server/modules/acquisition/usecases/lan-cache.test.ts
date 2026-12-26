import { encryptConnectorPayload } from '@server/modules/platform'
import { describe, expect, it, vi } from 'vitest'
import {
  cancelLanCachePrefetch,
  getLanCacheStatus,
  LanPrefetchGrantError,
  LanPrefetchRateLimitError,
  prefetchToLanCache,
  resetLanPrefetchRateLimiterForTest,
  resolveLanPrefetchLink,
} from './lan-cache'
import { signLanPrefetchGrant } from './lan-prefetch-grant'

describe('lan-cache usecases', () => {
  const env = {
    lanPrefetchGrantSecret: '0123456789abcdef0123456789abcdef',
    downloadResourceRefSecret: 'fallback-ref-secret',
    connectorCredentialsSecret: '0123456789abcdef0123456789abcdef',
    settings: { downloaderOrder: ['dl-2', 'dl-1'] } as never,
  }

  it('sorts series episodes deterministically, honors downloaderOrder, and omits linkUrl from RPC', async () => {
    const callLanNode = vi
      .fn()
      .mockResolvedValueOnce({ ok: false, reason: 'offline' })
      .mockResolvedValueOnce({
        ok: true,
        result: { queued: 2, skippedCached: 0, skippedActive: 0, skippedTooLarge: 0, skippedUnsupported: 0 },
      })

    const deps = {
      downloadersRepo: {
        listEnabled: vi.fn().mockResolvedValue([
          { id: 'dl-1', kind: 'agent', description: 'Home Win', healthStatus: 'online' },
          { id: 'dl-2', kind: 'agent', description: 'Offline Node', healthStatus: 'offline' },
        ]),
      },
      downloaderHub: { callLanNode },
      mediaFilesRepo: {
        listByTitles: vi.fn().mockResolvedValue([
          {
            id: 'f-2',
            storageId: 'st-1',
            key: 'Show/S01E02.mp4',
            objectKey: 'Show/S01E02.mp4',
            fileName: 'S01E02.mp4',
            sizeBytes: 200,
            seasonNumber: 1,
            episodeNumber: 2,
          },
          {
            id: 'f-1',
            storageId: 'st-1',
            key: 'Show/S01E01.mp4',
            objectKey: 'Show/S01E01.mp4',
            fileName: 'S01E01.mp4',
            sizeBytes: 100,
            seasonNumber: 1,
            episodeNumber: 1,
          },
        ]),
      },
    } as never

    const res = await prefetchToLanCache(deps, env, { mediaType: 'series', tmdbId: 100 })
    expect(res).toEqual({
      downloaderId: 'dl-1',
      nodeName: 'Home Win',
      totalMatched: 2,
      truncated: false,
      queued: 2,
      skippedCached: 0,
      skippedActive: 0,
      skippedTooLarge: 0,
      skippedUnsupported: 0,
    })

    expect(callLanNode).toHaveBeenNthCalledWith(1, 'dl-2', 'airtrove.lanPrefetch', expect.any(Array), 5000)
    const secondCallParams = callLanNode.mock.calls[1][2][0] as { items: Array<Record<string, unknown>> }
    expect(secondCallParams.items.map((item) => item.fileId)).toEqual(['f-1', 'f-2'])
    expect(secondCallParams.items[0]).not.toHaveProperty('linkUrl')
    expect(typeof secondCallParams.items[0].grant).toBe('string')
  })

  it('verifies grant, rate-limits excessive link requests, and resolves raw download target', async () => {
    resetLanPrefetchRateLimiterForTest()
    const nowMs = 1_798_200_000_000
    const grant = await signLanPrefetchGrant(env.lanPrefetchGrantSecret, {
      downloaderId: 'dl-1',
      fileId: 'f-1',
      exp: Math.floor(nowMs / 1000) + 3600,
    })

    const createRawDownloadRequest = vi.fn().mockResolvedValue({
      url: 'https://dl.quark.cn/file.mp4',
      headers: { Cookie: 'secret-cookie' },
      getOnly: true,
    })

    const encrypted = await encryptConnectorPayload(env.connectorCredentialsSecret, {
      driveSession: 'cookie=ok',
    })
    const deps = {
      mediaFilesRepo: {
        get: vi.fn().mockResolvedValue({
          id: 'f-1',
          storageId: 'st-quark',
          key: 'Show/S01E01.mp4',
          fileName: 'S01E01.mp4',
          sizeBytes: 12345,
        }),
      },
      storagesRepo: {
        getEnabled: vi.fn().mockResolvedValue({
          id: 'st-quark',
          kind: 'quark',
          endpoint: 'https://pan.quark.cn',
          bucket: '',
          region: 'auto',
          prefix: null,
          credentialsEncrypted: encrypted,
          options: { forcePathStyle: true },
        }),
      },
      storageGateways: {
        quark: { createRawDownloadRequest },
      },
    } as never

    await expect(
      resolveLanPrefetchLink(deps, env, { downloaderId: 'dl-wrong', fileId: 'f-1', grant, nowMs }),
    ).rejects.toBeInstanceOf(LanPrefetchGrantError)

    const resolved = await resolveLanPrefetchLink(deps, env, { downloaderId: 'dl-1', fileId: 'f-1', grant, nowMs })
    expect(resolved).toEqual({
      url: 'https://dl.quark.cn/file.mp4',
      headers: { Cookie: 'secret-cookie' },
      allowedHeaderDomains: ['quark.cn'],
      sizeBytes: 12345,
    })

    for (let i = 0; i < 9; i += 1) {
      await resolveLanPrefetchLink(deps, env, { downloaderId: 'dl-1', fileId: 'f-1', grant, nowMs })
    }
    await expect(
      resolveLanPrefetchLink(deps, env, { downloaderId: 'dl-1', fileId: 'f-1', grant, nowMs }),
    ).rejects.toBeInstanceOf(LanPrefetchRateLimitError)
  })

  it('aggregates node status and cancels prefetch tasks', async () => {
    const callLanNode = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        result: {
          lanUrl: 'http://192.168.10.10:18920',
          cacheUsedBytes: 1024,
          cacheMaxBytes: 2048,
          cachedCount: 1,
          watchCount: 0,
          active: [],
          queued: [],
          recentFailed: [],
        },
      })
      .mockResolvedValueOnce({ ok: true, result: { canceledActive: 1, canceledQueued: 3 } })

    const deps = {
      downloadersRepo: {
        listEnabled: vi.fn().mockResolvedValue([{ id: 'dl-1', kind: 'agent', description: 'Home', healthStatus: 'online' }]),
      },
      downloaderHub: { callLanNode },
    } as never

    const status = await getLanCacheStatus(deps)
    expect(status.nodes).toHaveLength(1)
    expect(status.nodes[0].lanServe).toBe(true)
    expect(status.nodes[0].cacheUsedBytes).toBe(1024)

    const canceled = await cancelLanCachePrefetch(deps, { downloaderId: 'dl-1' })
    expect(canceled).toEqual({ canceledActive: 1, canceledQueued: 3 })
  })
})
