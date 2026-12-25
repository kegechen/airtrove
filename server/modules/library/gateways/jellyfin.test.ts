import { hashSecret, type MediaServerUser } from '@server/modules/identity'
import type { AppPasswordsRepo } from '@server/modules/identity/ports'
import { encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createStoredFileProxy } from '@server/modules/storage/gateways/stored-file-proxy'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { JellyfinGatewayDeps as Deps } from './jellyfin'
import {
  createJellyfinAuth,
  createJellyfinMusicGenres,
  createJellyfinPlayTargetFetch,
  createJellyfinStorageRegistry,
} from './jellyfin'

const SECRET = '0123456789abcdef0123456789abcdef'
const admin: MediaServerUser = { id: 'user-1', name: 'Ada', role: 'admin' }
const viewer: MediaServerUser = { id: 'user-2', name: 'Bo', role: 'user' }

afterEach(() => vi.unstubAllGlobals())

async function fakeDeps() {
  const secretHash = await hashSecret('abcd-efgh-ijkl-mnop-qrst')
  const tokens = new Set<string>()
  const repo: Partial<AppPasswordsRepo> = {
    findBySecret: async (hash) =>
      hash === secretHash
        ? {
            password: { id: 'p1', userId: admin.id, name: 'TV', lastUsedAt: null, createdAt: 1, updatedAt: 1 },
            user: admin,
          }
        : null,
    createSession: vi.fn(async (input) => {
      tokens.add(input.tokenHash)
    }),
    findSessionUser: async (tokenHash) => (tokens.has(tokenHash) ? admin : null),
    revokeSession: async (tokenHash) => {
      tokens.delete(tokenHash)
    },
    getUser: async (id) => [admin, viewer].find((user) => user.id === id) ?? null,
    listUsers: async () => [admin, viewer],
  }
  const storage = {
    id: 'storage-1',
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'auto',
    prefix: null,
    credentialsEncrypted: await encryptConnectorPayload(SECRET, { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' }),
    options: { forcePathStyle: true },
  }
  const deps = {
    appPasswordsRepo: repo,
    storagesRepo: { getEnabled: async () => storage },
    storageGateways: {
      s3: {
        createDownloadLink: async (_c: unknown, input: { objectKey: string }) => `https://cdn.test/${input.objectKey}`,
      },
    },
  } as unknown as Deps
  return { deps, repo }
}

describe('Jellyfin host adapters', () => {
  it('serves each browsing genre and Other from the instance origin', async () => {
    const genres = await createJellyfinMusicGenres(
      { musicGenreGraph: async () => new Map() },
      'https://media.example.test',
    )
    expect(genres.group(['unknown style'])).toEqual(['Other'])
    expect(genres.cover('other')).toBe('https://media.example.test/music-genres/other-v1.png')
    expect(genres.cover('c-pop')).toBe('https://media.example.test/music-genres/c-pop-v1.png')
    expect(genres.cover('r&b')).toBe('https://media.example.test/music-genres/rnb-v1.png')
    expect(genres.cover('hip hop')).toBe('https://media.example.test/music-genres/hip-hop-v1.png')
    expect(genres.cover('unknown style')).toBeUndefined()
  })

  it('signs clients in with app passwords and maps people to Jellyfin users', async () => {
    const { deps, repo } = await fakeDeps()
    const auth = createJellyfinAuth(deps)
    const signedIn = await auth.authenticateByName({
      username: 'ada',
      password: 'abcd-efgh-ijkl-mnop-qrst',
      client: { client: 'Infuse', deviceId: 'tv' },
    })
    expect(signedIn?.user).toEqual({ id: 'user-1', name: 'Ada', isAdmin: true, allowedLibraryIds: null })
    expect(repo.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ client: { client: 'Infuse', device: null, deviceId: 'tv', version: null } }),
    )
    expect(await auth.authenticateByName({ username: 'ada', password: 'wrong', client: {} })).toBeNull()

    const accessToken = signedIn?.accessToken ?? ''
    expect((await auth.authenticateToken(accessToken, {}))?.id).toBe('user-1')
    await auth.logout?.(accessToken)
    expect(await auth.authenticateToken(accessToken, {})).toBeNull()

    expect(await auth.getUser('user-2')).toEqual({ id: 'user-2', name: 'Bo', isAdmin: false, allowedLibraryIds: null })
    expect(await auth.getUser('missing')).toBeNull()
    expect((await auth.listUsers()).map((user) => user.name)).toEqual(['Ada', 'Bo'])
  })

  it('redirects playback to the storage link and reads small files through it', async () => {
    const { deps } = await fakeDeps()
    const provider = createJellyfinStorageRegistry(deps, () => SECRET).get('storage-1')
    expect(provider?.storageId).toBe('storage-1')
    expect(await provider?.getPlayTarget('Movies/A.mkv')).toEqual({
      mode: 'redirect',
      url: 'https://cdn.test/Movies/A.mkv',
    })

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string) =>
        input.endsWith('A.srt')
          ? new Response('1\n00:00:01,000 --> 00:00:02,000\nhi')
          : new Response(null, { status: 404 }),
      ),
    )
    expect(await provider?.readSmallFile('Movies/A.srt')).toContain('hi')
    await expect(provider?.readSmallFile('Movies/B.srt')).rejects.toThrow('failed with HTTP 404')
  })

  it('prefers LAN direct redirect for getPlayTarget while keeping readSmallFile and readRange on cloud', async () => {
    const { deps } = await fakeDeps()
    const withCatalog = {
      ...deps,
      libraryCatalog: {
        getFileByStorageRemote: vi.fn(async () => ({
          storageId: 'storage-1',
          key: 'Movies/A.mkv',
          path: 'Movies/A.mkv',
          name: 'A.mkv',
          sizeBytes: 123_456_789,
        })),
      },
    } as unknown as Deps
    const resolve = vi
      .fn()
      .mockResolvedValueOnce('http://192.168.1.50:18920/lan/v1/stream/tok/A.mkv')
      .mockRejectedValueOnce(new Error('rpc timeout'))
    const provider = createJellyfinStorageRegistry(withCatalog, () => SECRET, { resolve }).get('storage-1')

    expect(await provider?.getPlayTarget('Movies/A.mkv')).toEqual({
      mode: 'redirect',
      url: 'http://192.168.1.50:18920/lan/v1/stream/tok/A.mkv',
    })
    expect(resolve).toHaveBeenCalledWith({
      storageId: 'storage-1',
      remoteId: 'Movies/A.mkv',
      remotePath: 'Movies/A.mkv',
      fileName: 'A.mkv',
      sizeBytes: 123_456_789,
    })

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      expect(await provider?.getPlayTarget('Movies/A.mkv')).toEqual({
        mode: 'redirect',
        url: 'https://cdn.test/Movies/A.mkv',
      })
    } finally {
      warn.mockRestore()
    }

    const fetchMock = vi.fn(async (input: string) =>
      input === 'https://cdn.test/Movies/A.srt'
        ? new Response('subtitle')
        : new Response('abcd', { status: 206, headers: { 'Content-Range': 'bytes 0-3/10' } }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const callsBefore = resolve.mock.calls.length
    expect(await provider?.readSmallFile('Movies/A.srt')).toBe('subtitle')
    expect(await provider?.readRange?.('Movies/A.mkv', 0, 4)).toEqual(new Uint8Array([97, 98, 99, 100]))
    expect(resolve).toHaveBeenCalledTimes(callsBefore)
  })

  it('proxies playback and small files for a storage without links', async () => {
    const { deps } = await fakeDeps()
    const request = (key: string) => ({ url: `https://drive.test/${key}`, headers: { Authorization: 'Bearer drive' } })
    const drive = {
      ...deps,
      storagesRepo: {
        getEnabled: async () => ({
          ...(await deps.storagesRepo?.getEnabled('storage-1')),
          kind: 'google_drive',
          credentialsEncrypted: await encryptConnectorPayload(SECRET, {
            clientId: 'id',
            clientSecret: 'secret',
            refreshToken: 'refresh',
          }),
        }),
      },
      storageGateways: {
        google_drive: {
          createDownloadRequest: async (_c: unknown, input: { objectKey: string }) => request(input.objectKey),
        },
      },
    } as unknown as Deps
    const provider = createJellyfinStorageRegistry(drive, () => SECRET).get('storage-1')
    expect(await provider?.getPlayTarget('Movies/A.mkv')).toEqual({
      mode: 'proxy',
      url: 'https://drive.test/Movies/A.mkv',
      headers: { Authorization: 'Bearer drive' },
    })
    const fetchMock = vi.fn(async (_input: string, _init?: RequestInit) => new Response('subtitle'))
    vi.stubGlobal('fetch', fetchMock)
    expect(await provider?.readSmallFile('Movies/A.srt')).toBe('subtitle')
    expect(fetchMock).toHaveBeenCalledWith('https://drive.test/Movies/A.srt', {
      headers: { Authorization: 'Bearer drive' },
    })
  })

  it('reads exactly the byte range a scan asks for, and nothing from a storage that ignores ranges', async () => {
    const { deps } = await fakeDeps()
    const provider = createJellyfinStorageRegistry(deps, () => SECRET).get('storage-1')
    const ranges: (string | null)[] = []
    let answer = (range: string) => {
      const [start, end] = range.slice('bytes='.length).split('-').map(Number)
      return new Response(new Uint8Array(end - start + 1).fill(7), {
        status: 206,
        headers: { 'content-range': `bytes ${start}-${end}/1000` },
      })
    }
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string, init?: RequestInit) => {
        expect(input).toBe('https://cdn.test/Music/A.flac')
        const range = new Headers(init?.headers).get('range')
        ranges.push(range)
        return answer(range ?? '')
      }),
    )
    expect(await provider?.readRange?.('Music/A.flac', 10, 4)).toEqual(new Uint8Array([7, 7, 7, 7]))
    expect(ranges).toEqual(['bytes=10-13'])

    answer = () => new Response(new Uint8Array(1000))
    expect(await provider?.readRange?.('Music/A.flac', 0, 4)).toBeNull()
    answer = () => new Response(new Uint8Array(8), { status: 206 })
    expect(await provider?.readRange?.('Music/A.flac', 0, 4)).toBeNull()
  })
})

describe('fetched subtitles in the Jellyfin storage registry', () => {
  it('reads a fetched subtitle from the database, and plays nothing from it [spec: subtitles/fetched-for-new-films]', async () => {
    const deps = {
      fetchedSubtitlesRepo: {
        get: async (id: string) =>
          id === 'sub-1' ? { id, content: '1\n00:00:01,000 --> 00:00:02,000\n你好\n' } : null,
      },
    } as unknown as Deps
    const storage = createJellyfinStorageRegistry(deps, () => SECRET).get('fetched-subtitles')
    expect(storage?.storageId).toBe('fetched-subtitles')
    await expect(storage?.readSmallFile('sub-1')).resolves.toContain('你好')
    await expect(storage?.readSmallFile('gone')).rejects.toThrow('no longer exists')
    await expect(storage?.getPlayTarget('sub-1')).rejects.toThrow('not a playable file')
  })
})

type DialCall = { url: string; headers: Headers; name: string; signal: AbortSignal }

function recordingDial(respond: (call: DialCall) => Promise<Response>) {
  const calls: DialCall[] = []
  const dial = (input: { url: string; headers: Headers; name: string }, signal: AbortSignal) => {
    const call = { url: input.url, headers: new Headers(input.headers), name: input.name, signal }
    calls.push(call)
    return respond(call)
  }
  return { dial, calls }
}

describe('playing a proxied film for a Jellyfin client', () => {
  const signal = () => new AbortController().signal

  it('dials the UC CDN again when the drive answers 522', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 522 }))
    const { dial, calls } = recordingDial(
      async () =>
        new Response('film', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-3/100', 'Content-Type': 'video/mp4' },
        }),
    )
    const fetchPlayTarget = createJellyfinPlayTargetFetch({
      storedFileProxy: createStoredFileProxy(fetchMock as unknown as typeof fetch, dial),
    })
    const response = await fetchPlayTarget('https://video-play-h-zb.drive.uc.cn/film.mp4?auth_key=one', {
      method: 'GET',
      headers: new Headers({ Cookie: 'session=secret', Range: 'bytes=0-3', 'If-Range': '"v1"' }),
      signal: signal(),
    })
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('film')
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0]!.headers.get('Cookie')).toBe('session=secret')
    expect(calls[0]!.headers.get('Range')).toBe('bytes=0-3')
    expect(calls[0]!.headers.get('If-Range')).toBe('"v1"')
  })

  it('keeps an open link on a redirect follow with the range and conditional headers', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('film', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-3/100', 'Content-Type': 'video/mp4' },
        }),
    )
    const { dial, calls } = recordingDial(async () => {
      throw new Error('The dial must not be used for an open link.')
    })
    const fetchPlayTarget = createJellyfinPlayTargetFetch({
      storedFileProxy: createStoredFileProxy(fetchMock as unknown as typeof fetch, dial),
    })
    const response = await fetchPlayTarget('https://cdn.aliyun.example.test/film.mp4?sig=1', {
      method: 'GET',
      headers: new Headers({ Range: 'bytes=0-3', 'If-Range': '"v1"' }),
      signal: signal(),
    })
    expect(response.status).toBe(206)
    expect(await response.text()).toBe('film')
    expect(fetchMock).toHaveBeenCalledWith(
      'https://cdn.aliyun.example.test/film.mp4?sig=1',
      expect.objectContaining({ redirect: 'follow' }),
    )
    const sent = new Headers(fetchMock.mock.calls[0]![1]?.headers)
    expect(sent.get('Range')).toBe('bytes=0-3')
    expect(sent.get('If-Range')).toBe('"v1"')
    expect(calls).toEqual([])
  })

  it('refuses a redirect from a link that carries credentials, without a location', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('private', { status: 302, headers: { Location: 'https://other.test/' } }),
    )
    const { dial, calls } = recordingDial(async () => {
      throw new Error('The dial must not be used for a non-CDN link.')
    })
    const fetchPlayTarget = createJellyfinPlayTargetFetch({
      storedFileProxy: createStoredFileProxy(fetchMock as unknown as typeof fetch, dial),
    })
    const response = await fetchPlayTarget('https://drive.example.test/film.mp4', {
      method: 'GET',
      headers: new Headers({ Authorization: 'Bearer drive', 'If-Range': '"v1"' }),
      signal: signal(),
    })
    expect(response.status).toBe(502)
    expect(response.headers.has('location')).toBe(false)
    expect(await response.text()).toBe('')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      'https://drive.example.test/film.mp4',
      expect.objectContaining({ redirect: 'manual' }),
    )
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('If-Range')).toBe('"v1"')
    expect(calls).toEqual([])
  })

  it('sends HEAD with no range and keeps the content length', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response('ignored', { headers: { 'Content-Length': '10', 'Content-Type': 'video/mp4' } }),
    )
    const { dial } = recordingDial(async () => {
      throw new Error('The dial must not be used for a non-CDN link.')
    })
    const fetchPlayTarget = createJellyfinPlayTargetFetch({
      storedFileProxy: createStoredFileProxy(fetchMock as unknown as typeof fetch, dial),
    })
    const response = await fetchPlayTarget('https://drive.example.test/film.mp4', {
      method: 'HEAD',
      headers: new Headers({ Cookie: 'session=drive' }),
      signal: signal(),
    })
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const init = fetchMock.mock.calls[0]![1]
    expect(init?.method).toBe('HEAD')
    expect(new Headers(init?.headers).has('Range')).toBe(false)
    expect(response.headers.get('content-length')).toBe('10')
    expect(response.body).toBeNull()
  })

  it('passes a conditional 304 on with its ETag and no body', async () => {
    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, _init?: RequestInit) =>
        new Response(null, { status: 304, headers: { ETag: '"v1"' } }),
    )
    const { dial } = recordingDial(async () => {
      throw new Error('The dial must not be used for a non-CDN link.')
    })
    const fetchPlayTarget = createJellyfinPlayTargetFetch({
      storedFileProxy: createStoredFileProxy(fetchMock as unknown as typeof fetch, dial),
    })
    const response = await fetchPlayTarget('https://drive.example.test/film.mp4', {
      method: 'GET',
      headers: new Headers({ Cookie: 'session=drive', 'If-None-Match': '"v1"' }),
      signal: signal(),
    })
    expect(response.status).toBe(304)
    expect(response.headers.get('etag')).toBe('"v1"')
    expect(response.body).toBeNull()
    expect(new Headers(fetchMock.mock.calls[0]![1]?.headers).get('If-None-Match')).toBe('"v1"')
  })

  it('rejects and aborts the fetch signal when the caller aborts a pending read', async () => {
    const controller = new AbortController()
    let fetchSignal: AbortSignal | undefined
    const fetchMock = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      fetchSignal = init?.signal ?? undefined
      return new Promise<Response>(() => {})
    })
    const { dial } = recordingDial(() => new Promise<Response>(() => {}))
    const fetchPlayTarget = createJellyfinPlayTargetFetch({
      storedFileProxy: createStoredFileProxy(fetchMock as unknown as typeof fetch, dial),
    })
    const promise = fetchPlayTarget('https://video-play-h-zb.drive.uc.cn/film.mp4?auth_key=one', {
      method: 'GET',
      headers: new Headers({ Cookie: 'session=secret' }),
      signal: controller.signal,
    })
    controller.abort()
    await expect(promise).rejects.toBeDefined()
    expect(fetchSignal?.aborted).toBe(true)
  })

  it('passes a 522 from any other drive on and never dials it', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 522 }))
    const { dial, calls } = recordingDial(async () => new Response('film', { status: 206 }))
    const fetchPlayTarget = createJellyfinPlayTargetFetch({
      storedFileProxy: createStoredFileProxy(fetchMock as unknown as typeof fetch, dial),
    })
    const response = await fetchPlayTarget('https://drive.example.test/f', {
      method: 'GET',
      headers: new Headers({ Cookie: 'session=drive' }),
      signal: signal(),
    })
    expect(response.status).toBe(522)
    expect(calls).toEqual([])
  })
})
