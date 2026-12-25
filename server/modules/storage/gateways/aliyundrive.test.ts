import { createHash } from 'node:crypto'
import { ALIYUNDRIVE_CLIENT, createFakeAliyunDrive } from '@server/test-support/fake-aliyundrive'
import { describe, expect, it, vi } from 'vitest'
import type { StorageConfig } from '../ports'
import { createAliyunDriveStorageGateway } from './aliyundrive'
import { createAliyunDriveOAuth } from './aliyundrive-oauth'

async function setup(bucket = 'resource', options: Parameters<typeof createFakeAliyunDrive>[0] = {}) {
  const drive = createFakeAliyunDrive(options)
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init)
    return (await drive.handle(request)) ?? new Response('Not Found', { status: 404 })
  }) as typeof fetch
  const oauth = createAliyunDriveOAuth(fetchImpl)
  const authorizationUrl = oauth.authorizationUrl({
    clientId: ALIYUNDRIVE_CLIENT.clientId,
    redirectUri: 'https://app.test/api/storages/aliyundrive/callback',
    state: 'state-1',
  })
  const code = new URL(drive.approve(authorizationUrl), 'https://app.test').searchParams.get('code') ?? ''
  const tokens = await oauth.redeemCode({ client: ALIYUNDRIVE_CLIENT, code, redirectUri: '' })
  let accessToken = tokens.accessToken
  let invalidated = 0
  const config: StorageConfig = {
    kind: 'aliyundrive',
    endpoint: 'https://openapi.alipan.com',
    bucket,
    region: 'auto',
    prefix: 'Airtrove',
    credentials: { ...ALIYUNDRIVE_CLIENT, refreshToken: tokens.refreshToken },
    options: { forcePathStyle: true },
    session: {
      async accessToken() {
        return accessToken
      },
      invalidate() {
        invalidated += 1
      },
    },
  }
  return {
    drive,
    fetchImpl,
    config,
    gateway: createAliyunDriveStorageGateway(fetchImpl, () => new Date('2026-12-17T00:00:00Z')),
    expireAccessToken: () => {
      accessToken = 'expired'
    },
    restoreAccessToken: (next: string) => {
      accessToken = next
    },
    invalidations: () => invalidated,
    account: tokens.account,
  }
}

async function putParts(fetchImpl: typeof fetch, grants: { partNumber: number; url: string }[], chunks: string[]) {
  for (const grant of grants) {
    const body = new TextEncoder().encode(chunks[grant.partNumber - 1])
    const response = await fetchImpl(grant.url, { method: 'PUT', body })
    expect(response.status).toBe(200)
  }
}

describe('Aliyun Drive storage gateway', () => {
  it('[spec: storages/aliyundrive-files] writes a file under its path, creating folders, in parts sent in order', async () => {
    const { drive, fetchImpl, config, gateway } = await setup()
    expect(gateway.uploadMode).toBe('sequential')

    const created = await gateway.createMultipartUpload(config, {
      objectKey: 'Airtrove/Movies/Film (2024)/Film.mkv',
      fileName: 'Film.mkv',
      totalBytes: 250 * 1024,
      partSizeBytes: 1024,
      contentType: 'video/x-matroska',
    })
    expect(created.partSizeBytes).toBe(100 * 1024)
    expect(created.partCount).toBe(3)
    expect(created.initialParts?.map((part) => part.partNumber)).toEqual([1, 2, 3])
    expect(created.initialParts?.every((part) => !part.headers)).toBe(true)
    expect(drive.file('resource', 'Airtrove/Movies/Film (2024)')?.type).toBe('folder')

    const renewed = await gateway.presignUploadParts?.(config, {
      objectKey: 'Airtrove/Movies/Film (2024)/Film.mkv',
      providerUploadId: created.providerUploadId,
      partNumbers: [2, 3],
      partSizeBytes: created.partSizeBytes ?? 0,
      totalBytes: 250 * 1024,
      expiresInSeconds: 900,
    })
    expect(renewed?.map((part) => part.partNumber)).toEqual([2, 3])
    const one = await gateway.presignUploadPart(config, {
      objectKey: 'Airtrove/Movies/Film (2024)/Film.mkv',
      providerUploadId: created.providerUploadId,
      partNumber: 1,
      partSizeBytes: created.partSizeBytes ?? 0,
      totalBytes: 250 * 1024,
      expiresInSeconds: 900,
    })
    expect(one.expiresAt).toBe(Date.parse('2026-12-17T00:50:00Z'))

    const outOfOrder = await fetchImpl(renewed?.[0]?.url ?? '', { method: 'PUT', body: new TextEncoder().encode('b') })
    expect(outOfOrder.status).toBe(409)
    await putParts(fetchImpl, [one, ...(renewed ?? [])], ['a', 'b', 'c'])

    expect(await gateway.locateUpload(config, 'Airtrove/Movies/Film (2024)/Film.mkv')).toBeNull()
    const completed = await gateway.completeMultipartUpload(config, {
      objectKey: 'Airtrove/Movies/Film (2024)/Film.mkv',
      providerUploadId: created.providerUploadId,
      parts: [],
    })
    expect(completed.etag).toMatch(/^HASH/u)
    expect(await gateway.locateUpload(config, 'Airtrove/Movies/Film (2024)/Film.mkv')).toBe(
      'Airtrove/Movies/Film (2024)/Film.mkv',
    )
  })

  it('[spec: storages/aliyundrive-files] replaces a file already at the path only once the new one is complete', async () => {
    const { drive, fetchImpl, config, gateway } = await setup()
    const folder = drive.add('resource', 'root', 'Airtrove', 'folder')
    const previous = drive.add('resource', folder.id, 'Film.mkv', 'file', 3)
    const created = await gateway.createMultipartUpload(config, {
      objectKey: 'Airtrove/Film.mkv',
      fileName: 'Film.mkv',
      totalBytes: 5,
      partSizeBytes: 8 * 1024 * 1024,
    })
    expect(drive.file('resource', 'Airtrove/Film.mkv')?.id).toBe(previous.id)
    await putParts(fetchImpl, created.initialParts ?? [], ['fresh'])
    await gateway.completeMultipartUpload(config, {
      objectKey: 'Airtrove/Film.mkv',
      providerUploadId: created.providerUploadId,
      parts: [],
    })
    expect(previous.trashed).toBe(true)
    expect(drive.file('resource', 'Airtrove/Film.mkv')?.size).toBe(5)
  })

  it('stores a file the drive already holds by its content and still uploads one it does not hold', async () => {
    const { drive, config, gateway } = await setup()
    const folder = drive.add('resource', 'root', 'Airtrove', 'folder')
    const previous = drive.add('resource', folder.id, 'Film.mkv', 'file', 3)
    const content = new TextEncoder().encode('held-film-bytes')
    drive.hold(content)
    const token = await config.session!.accessToken()
    const seed = gateway.rapidUploadSeed!(token)
    const offset = Number(BigInt(`0x${seed}`) % BigInt(content.length))
    const proof = Buffer.from(content.slice(offset, offset + 8)).toString('base64')
    const sha1 = createHash('sha1').update(content).digest('hex').toUpperCase()

    const rapid = await gateway.createMultipartUpload(config, {
      objectKey: 'Airtrove/Film.mkv',
      fileName: 'Film.mkv',
      totalBytes: content.length,
      partSizeBytes: 8 * 1024 * 1024,
      contentHash: { sha1, proof, seed },
    })
    expect(rapid).toMatchObject({ instant: true, resultEtag: sha1 })
    expect(previous.trashed).toBe(true)
    expect(drive.file('resource', 'Airtrove/Film.mkv')?.contentHash).toBe(sha1)

    const plain = await gateway.createMultipartUpload(config, {
      objectKey: 'Airtrove/Other.mkv',
      fileName: 'Other.mkv',
      totalBytes: 5,
      partSizeBytes: 8 * 1024 * 1024,
      contentHash: { sha1: '0'.repeat(40), proof: 'AAAA', seed },
    })
    expect(plain.instant).toBeUndefined()
    expect(plain.initialParts).toHaveLength(1)
  })

  it('proves a file it never held by the bytes the drive asks for [spec: downloads/hash-cache/look-ups/spot-check-answered]', async () => {
    const { drive, config, gateway } = await setup()
    const content = new TextEncoder().encode('held-film-bytes')
    drive.hold(content)
    const sha1 = createHash('sha1').update(content).digest('hex')
    const read = vi.fn(async ({ offset, length }: { offset: number; length: number }) =>
      content.slice(offset, offset + length),
    )
    const proving = { sizeBytes: content.length, sha1, signal: new AbortController().signal }
    const contentHash = await gateway.proveContent!(config, { ...proving, read })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0].length).toBeLessThanOrEqual(8)
    const upload = { objectKey: 'Airtrove/Film.mkv', fileName: 'Film.mkv', totalBytes: content.length }
    const saved = await gateway.createMultipartUpload(config, {
      ...upload,
      partSizeBytes: 1024,
      contentHash: contentHash!,
    })
    expect(saved.instant).toBe(true)

    expect(await gateway.proveContent!(config, { ...proving, read: async () => null })).toBeNull()
    expect(await gateway.proveContent!({ ...config, session: undefined }, { ...proving, read })).toBeNull()
  })

  it('removes the one file it saved, and nothing that took its name [spec: downloads/hash-cache/look-ups/landing-undone]', async () => {
    const { drive, config, gateway } = await setup()
    const folder = drive.add('resource', 'root', 'Airtrove', 'folder')
    const film = drive.add('resource', folder.id, 'Film.mkv', 'file', 3)
    const objectKey = 'Airtrove/Film.mkv'
    const ref = (fileId: string) => JSON.stringify({ driveId: 'resource', fileId, uploadId: '', parentId: folder.id })
    await gateway.removeFile!(config, { objectKey, fileId: ref('another') })
    await gateway.removeFile!(config, { objectKey, sizeBytes: 4 })
    await gateway.removeFile!(config, { objectKey: 'Airtrove/Gone.mkv', sizeBytes: 3 })
    expect(film.trashed).toBeFalsy()
    await gateway.removeFile!(config, { objectKey, fileId: ref(film.id) })
    expect(film.trashed).toBe(true)
  })

  it('uploads a held file part by part when its proof was made for another access token', async () => {
    const { drive, config, gateway } = await setup()
    const content = new TextEncoder().encode('held-film-bytes')
    drive.hold(content)
    const sha1 = createHash('sha1').update(content).digest('hex').toUpperCase()
    const created = await gateway.createMultipartUpload(config, {
      objectKey: 'Airtrove/Film.mkv',
      fileName: 'Film.mkv',
      totalBytes: content.length,
      partSizeBytes: 8 * 1024 * 1024,
      contentHash: { sha1, proof: 'AAAA', seed: gateway.rapidUploadSeed!('an-earlier-token') },
    })
    expect(created.instant).toBeUndefined()
    expect(created.initialParts).toHaveLength(1)
    expect(created.isUnproven).toBe(true)
  })

  it('stores a held file even when Aliyun Drive opens no upload for it', async () => {
    const { drive, config, gateway } = await setup('resource', { rapidUploadId: false })
    const folder = drive.add('resource', 'root', 'Airtrove', 'folder')
    const previous = drive.add('resource', folder.id, 'Film.mkv', 'file', 3)
    const content = new TextEncoder().encode('held-film-bytes')
    drive.hold(content)
    const seed = gateway.rapidUploadSeed!(await config.session!.accessToken())
    const offset = Number(BigInt(`0x${seed}`) % BigInt(content.length))
    const sha1 = createHash('sha1').update(content).digest('hex').toUpperCase()
    const created = await gateway.createMultipartUpload(config, {
      objectKey: 'Airtrove/Film.mkv',
      fileName: 'Film.mkv',
      totalBytes: content.length,
      partSizeBytes: 8 * 1024 * 1024,
      contentHash: { sha1, proof: Buffer.from(content.slice(offset, offset + 8)).toString('base64'), seed },
    })
    expect(created).toMatchObject({ instant: true, resultEtag: sha1 })
    expect(previous.trashed).toBe(true)
  })

  it('[spec: storages/parts-in-order-resumed] lists the parts the drive already holds of an unfinished file, across pages', async () => {
    const { fetchImpl, config, gateway } = await setup('resource', { partsPerPage: 1 })
    const input = { objectKey: 'Airtrove/Film.mkv', fileName: 'Film.mkv', totalBytes: 250 * 1024, partSizeBytes: 1024 }
    const created = await gateway.createMultipartUpload(config, input)
    const ref = { objectKey: input.objectKey, providerUploadId: created.providerUploadId }
    expect(await gateway.listUploadedParts?.(config, ref)).toEqual([])

    await putParts(fetchImpl, (created.initialParts ?? []).slice(0, 2), ['a', 'b'])

    expect(await gateway.listUploadedParts?.(config, ref)).toEqual([
      { partNumber: 1, etag: '"etag-1"' },
      { partNumber: 2, etag: '"etag-2"' },
    ])
    await gateway.abortMultipartUpload(config, ref)
    const gone = JSON.stringify({ driveId: 'resource', fileId: 'missing', uploadId: 'x', parentId: 'root' })
    expect(await gateway.listUploadedParts?.(config, { ...ref, providerUploadId: gone })).toBeNull()
  })

  it('[spec: storages/aliyundrive-files] gives up an upload without touching the drive’s other files', async () => {
    const { drive, config, gateway } = await setup()
    const kept = drive.add('resource', 'root', 'Keep.mkv', 'file', 1)
    const created = await gateway.createMultipartUpload(config, {
      objectKey: 'Keep.mkv',
      fileName: 'Keep.mkv',
      totalBytes: 5,
      partSizeBytes: 8 * 1024 * 1024,
    })
    await gateway.abortMultipartUpload(config, { objectKey: 'Keep.mkv', providerUploadId: created.providerUploadId })
    await gateway.abortMultipartUpload(config, {
      objectKey: 'Keep.mkv',
      providerUploadId: JSON.stringify({ driveId: 'resource', fileId: 'missing', uploadId: 'x', parentId: 'root' }),
    })
    expect(kept.trashed).toBe(false)
    await expect(
      gateway.abortMultipartUpload(config, { objectKey: 'Keep.mkv', providerUploadId: 'not-json' }),
    ).rejects.toThrow('Invalid Aliyun Drive upload reference.')
  })

  it('[spec: storages/aliyundrive-files] scans every file under the library folder across pages and folders', async () => {
    const { drive, config, gateway } = await setup()
    const root = drive.add('resource', 'root', 'Airtrove', 'folder')
    const movies = drive.add('resource', root.id, 'Movies', 'folder')
    for (let index = 0; index < 120; index += 1) {
      drive.add('resource', movies.id, `Film ${String(index).padStart(3, '0')}.mkv`, 'file', index + 1)
    }
    const music = drive.add('resource', root.id, 'Music', 'folder')
    drive.add('resource', music.id, 'Song.flac', 'file', 9)
    drive.add('resource', 'root', 'Outside.mkv', 'file', 1)

    const keys: string[] = []
    let cursor: string | null = null
    do {
      const page = await gateway.listFiles(config, { path: 'Airtrove', cursor })
      keys.push(...page.files.map((file) => file.key))
      cursor = page.cursor
    } while (cursor)
    expect(keys).toHaveLength(121)
    expect(keys).toContain('Airtrove/Music/Song.flac')
    expect(keys).toContain('Airtrove/Movies/Film 119.mkv')
    expect(keys).not.toContain('Outside.mkv')

    const first = await gateway.listFiles(config, { path: '/Airtrove/', cursor: null })
    const song = (await gateway.listFiles(config, { path: 'Airtrove/Music', cursor: null })).files[0]
    expect(song).toMatchObject({ key: 'Airtrove/Music/Song.flac', name: 'Song.flac', sizeBytes: 9 })
    expect(song?.revision).toContain('aliyundrive')
    expect(first.folders?.map((folder) => folder.path)).toEqual(['Airtrove/Movies', 'Airtrove/Music'])
    await expect(gateway.listFiles(config, { path: 'Missing', cursor: null })).rejects.toThrow('not a folder')
  })

  it('[spec: storages/aliyundrive-files] opens a stored file through a direct download link', async () => {
    const { drive, fetchImpl, config, gateway } = await setup()
    drive.add('resource', 'root', 'Film.mkv', 'file', 3)
    const link = await gateway.createDownloadLink?.(config, { objectKey: 'Film.mkv', expiresInSeconds: 3600 })
    expect(link).toContain('expires=3600')
    const driveInfoCallsAfterFirst = drive.calls.filter((call) => call === '/adrive/v1.0/user/getDriveInfo').length
    expect(driveInfoCallsAfterFirst).toBe(1)
    expect(await gateway.createDownloadLink?.(config, { objectKey: 'Film.mkv', expiresInSeconds: 10 })).toContain(
      'expires=60',
    )
    expect(drive.calls.filter((call) => call === '/adrive/v1.0/user/getDriveInfo')).toHaveLength(
      driveInfoCallsAfterFirst,
    )
    // probe() must still hit /adrive/v1.0/user/getDriveInfo even when driveIdCache is warm.
    await gateway.probe(config)
    const driveInfoCallsAfterProbe = drive.calls.filter((call) => call === '/adrive/v1.0/user/getDriveInfo').length
    expect(driveInfoCallsAfterProbe).toBe(driveInfoCallsAfterFirst + 1)

    // After a 401 retry switches to a fresh access token, driveIdCache must store under the new token's seed.
    let token = 'expired-token'
    const validToken = await config.session!.accessToken()
    const rotatingConfig: StorageConfig = {
      ...config,
      session: {
        async accessToken() {
          return token
        },
        invalidate() {
          token = validToken
        },
      },
    }
    const rotatingGateway = createAliyunDriveStorageGateway(fetchImpl)
    expect(await rotatingGateway.createDownloadLink?.(rotatingConfig, { objectKey: 'Film.mkv', expiresInSeconds: 3600 })).toContain(
      'expires=3600',
    )
    const callsAfterRetry = drive.calls.filter((call) => call === '/adrive/v1.0/user/getDriveInfo').length
    expect(await rotatingGateway.createDownloadLink?.(rotatingConfig, { objectKey: 'Film.mkv', expiresInSeconds: 3600 })).toContain(
      'expires=3600',
    )
    expect(drive.calls.filter((call) => call === '/adrive/v1.0/user/getDriveInfo')).toHaveLength(callsAfterRetry)
    expect(await gateway.createDownloadLink?.(config, { objectKey: 'Film.mkv', expiresInSeconds: 99_999 })).toContain(
      'expires=14400',
    )
    expect(await gateway.createDownloadLink?.(config, { objectKey: 'Film.mkv', expiresInSeconds: Number.NaN })).toContain(
      'expires=3600',
    )
    expect(gateway.createDownloadRequest).toBeUndefined()
    await expect(
      gateway.createDownloadLink?.(config, { objectKey: 'Gone.mkv', expiresInSeconds: 3600 }),
    ).rejects.toThrow('is not in the Aliyun Drive storage')

    const unsafeGateway = createAliyunDriveStorageGateway((async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init)
      if (new URL(request.url).pathname === '/adrive/v1.0/openFile/getDownloadUrl') {
        return Response.json({ url: 'http://download.fake-alipan.test/Film.mkv' })
      }
      return (await drive.handle(request)) ?? new Response('Not Found', { status: 404 })
    }) as typeof fetch)
    await expect(
      unsafeGateway.createDownloadLink?.(config, { objectKey: 'Film.mkv', expiresInSeconds: 3600 }),
    ).rejects.toThrow('unsafe download URL')
  })

  it('lists the folders of a drive for the folder picker, by path', async () => {
    const { drive, config, gateway } = await setup('backup')
    const media = drive.add('backup', 'root', 'Media', 'folder')
    drive.add('backup', media.id, 'Library', 'folder')
    drive.add('backup', 'root', 'notes.txt', 'file', 1)
    drive.add('resource', 'root', 'Elsewhere', 'folder')
    expect(await gateway.listFolders?.(config, { parent: '' })).toEqual([{ name: 'Media', locator: 'Media' }])
    expect(await gateway.listFolders?.(config, { parent: 'Media' })).toEqual([
      { name: 'Library', locator: 'Media/Library' },
    ])
  })

  it('reads the space of the account and probes the chosen drive', async () => {
    const { config, gateway } = await setup()
    expect(await gateway.readQuota?.(config)).toEqual({ totalBytes: 1_000_000, usedBytes: 4_000 })
    await gateway.probe(config)
    await gateway.probe({ ...config, bucket: 'explicit-drive-id' })
    const noResource = await setup('resource', { resourceDrive: false })
    await expect(noResource.gateway.probe(noResource.config)).rejects.toThrow('not authorized for the resource drive')
    const backup = await setup('backup', { resourceDrive: false })
    await backup.gateway.probe(backup.config)
  })

  it('asks for a fresh access token once when the drive refuses the one it has', async () => {
    const { config, gateway, expireAccessToken, invalidations } = await setup()
    expireAccessToken()
    await expect(gateway.probe(config)).rejects.toThrow(/HTTP 401 \(AccessTokenInvalid\)/u)
    expect(invalidations()).toBe(1)
    await expect(gateway.probe({ ...config, session: undefined })).rejects.toThrow('not authorized')
  })
})

describe('Aliyun Drive OAuth', () => {
  it('signs in with the app’s secret and names the account', async () => {
    const { account, drive } = await setup()
    expect(account).toBe('Owner')
    expect(drive.calls).toContain('/oauth/access_token')
  })

  it('names a refused refresh as a grant Aliyun Drive no longer accepts', async () => {
    const drive = createFakeAliyunDrive()
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) =>
      (await drive.handle(new Request(input, init))) ?? new Response(null, { status: 404 })) as typeof fetch
    const oauth = createAliyunDriveOAuth(fetchImpl)
    await expect(oauth.refresh({ client: ALIYUNDRIVE_CLIENT, refreshToken: 'unknown' })).rejects.toMatchObject({
      name: 'AliyunDriveGrantError',
    })
    await expect(
      oauth.refresh({ client: { ...ALIYUNDRIVE_CLIENT, clientSecret: 'wrong' }, refreshToken: 'unknown' }),
    ).rejects.toMatchObject({ name: 'AliyunDriveGrantError' })
    const url = new URL(oauth.authorizationUrl({ clientId: 'id', redirectUri: 'https://app.test/cb', state: 's' }))
    expect(url.searchParams.get('scope')).toBe('user:base,file:all:read,file:all:write')
    expect(url.searchParams.get('response_type')).toBe('code')
  })
})
