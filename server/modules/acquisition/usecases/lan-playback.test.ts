import { describe, expect, it, vi } from 'vitest'
import { createLanPlaybackResolver } from './lan-playback'

describe('createLanPlaybackResolver', () => {
  const baseInput = {
    storageId: 'st-1',
    remoteId: 'file-1',
    remotePath: 'Movies/Demo.mkv',
    fileName: 'Demo.mkv',
    sizeBytes: 1024 * 1024 * 10,
  }

  const cnClient = {
    ip: '240e:1234:5678:9abc::1',
    country: 'CN',
  }

  it('returns undefined when disabled, non-CN, or missing hub', () => {
    const downloadersRepo = { listEnabled: vi.fn() } as never
    const hub = { idFromName: vi.fn(), get: vi.fn() } as never

    expect(
      createLanPlaybackResolver(
        { downloadersRepo },
        { DOWNLOADER_HUB: hub, settings: { lanDirectPlayEnabled: false, lanDirectPlayIpv4: true } as never },
        cnClient,
      ),
    ).toBeUndefined()

    expect(
      createLanPlaybackResolver(
        { downloadersRepo },
        { DOWNLOADER_HUB: hub, settings: { lanDirectPlayEnabled: true, lanDirectPlayIpv4: true } as never },
        { ...cnClient, country: 'US' },
      ),
    ).toBeUndefined()

    expect(
      createLanPlaybackResolver(
        { downloadersRepo },
        { DOWNLOADER_HUB: undefined as never, settings: { lanDirectPlayEnabled: true, lanDirectPlayIpv4: true } as never },
        cnClient,
      ),
    ).toBeUndefined()
  })

  it('queries only online agent downloaders and validates returned LAN URL', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      Response.json({ url: 'http://192.168.1.50:18920/lan/v1/stream/abc.def/Demo.mkv' }),
    )
    const downloadersRepo = {
      listEnabled: vi.fn().mockResolvedValue([
        { id: 'dl-offline', kind: 'agent', healthStatus: 'offline' },
        { id: 'dl-aria2', kind: 'aria2', healthStatus: 'online' },
        { id: 'dl-online', kind: 'agent', healthStatus: 'online' },
      ]),
    } as never
    const hub = {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => ({ fetch: fetchMock })),
    } as never

    const resolver = createLanPlaybackResolver(
      { downloadersRepo },
      { DOWNLOADER_HUB: hub, settings: { lanDirectPlayEnabled: true, lanDirectPlayIpv4: true } as never },
      cnClient,
    )
    expect(resolver).toBeDefined()

    const url = await resolver?.resolve(baseInput)
    expect(url).toBe('http://192.168.1.50:18920/lan/v1/stream/abc.def/Demo.mkv')
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('rejects unsafe URLs returned by hub', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      Response.json({ url: 'http://169.254.169.254:18920/lan/v1/stream/abc/Demo.mkv' }),
    )
    const downloadersRepo = {
      listEnabled: vi.fn().mockResolvedValue([{ id: 'dl-online', kind: 'agent', healthStatus: 'online' }]),
    } as never
    const hub = {
      idFromName: vi.fn((id: string) => id),
      get: vi.fn(() => ({ fetch: fetchMock })),
    } as never

    const resolver = createLanPlaybackResolver(
      { downloadersRepo },
      { DOWNLOADER_HUB: hub, settings: { lanDirectPlayEnabled: true, lanDirectPlayIpv4: false } as never },
      cnClient,
    )
    expect(await resolver?.resolve(baseInput)).toBeNull()
  })
})
