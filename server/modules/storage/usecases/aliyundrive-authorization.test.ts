import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createMemoryLeases } from '@server/modules/platform/testing'
import type { Deps } from '@server/modules/views/usecases/deps'
import { ALIYUNDRIVE_RELAY, createFakeAliyunDrive } from '@server/test-support/fake-aliyundrive'
import { describe, expect, it, vi } from 'vitest'
import { createAliyunDriveRelay } from '../gateways/aliyundrive-relay'
import { AliyunDriveGrantError, type AliyunDriveOAuth, AliyunDriveOAuthError, type StorageRecord } from '../ports'
import {
  AliyunDriveAuthorizationError,
  completeAliyunDriveAuthorization,
  createAliyunDriveSession,
  openAliyunDriveDraftSession,
  pollAliyunDriveScan,
  redeemAliyunDriveGrant,
  refreshAliyunDriveSessions,
  startAliyunDriveAuthorization,
  startAliyunDriveScan,
} from './aliyundrive-authorization'

const SECRET = '0123456789abcdef0123456789abcdef'
const REDIRECT_URI = 'https://app.test/api/storages/aliyundrive/callback'
const CLIENT = { clientId: 'app-1', clientSecret: 'app-secret-1' }

function fakeOAuth() {
  let issued = 0
  const live = new Set<string>()
  const issue = () => {
    issued += 1
    const refreshToken = `refresh-${issued}`
    live.add(refreshToken)
    return { accessToken: `access-${issued}`, refreshToken, expiresAt: Date.now() + 2 * 60 * 60 * 1000 }
  }
  const oauth = {
    authorizationUrl: vi.fn(
      (input: { clientId: string; state: string }) =>
        `https://openapi.alipan.com/oauth/authorize?client_id=${input.clientId}&state=${input.state}`,
    ),
    redeemCode: vi.fn(async (input: { code: string }) => {
      if (input.code !== 'code-1') throw new AliyunDriveGrantError('InvalidCode')
      return { ...issue(), account: 'Owner' }
    }),
    refresh: vi.fn(async (input: { refreshToken: string }) => {
      if (!live.delete(input.refreshToken)) throw new AliyunDriveGrantError('RefreshTokenInvalid')
      return issue()
    }),
  } satisfies AliyunDriveOAuth
  return { oauth, revokeAll: () => live.clear() }
}

async function authorize(oauth: AliyunDriveOAuth, code = 'code-1') {
  const started = await startAliyunDriveAuthorization({ aliyunDriveOAuth: oauth }, SECRET, {
    client: CLIENT,
    redirectUri: REDIRECT_URI,
  })
  const state = new URL(started.authorizationUrl).searchParams.get('state') ?? undefined
  return {
    started,
    completed: await completeAliyunDriveAuthorization({ aliyunDriveOAuth: oauth }, SECRET, {
      transaction: started.transaction,
      state,
      code,
      error: undefined,
      errorDescription: undefined,
      redirectUri: REDIRECT_URI,
    }),
  }
}

async function storageWith(oauth: AliyunDriveOAuth) {
  const { completed } = await authorize(oauth)
  const credentials = await redeemAliyunDriveGrant(SECRET, completed.authorization)
  const record = {
    id: 'storage-1',
    kind: 'aliyundrive',
    endpoint: 'https://openapi.alipan.com',
    credentialsEncrypted: await encryptConnectorPayload(SECRET, credentials),
  } as StorageRecord
  const saveCredentials = vi.fn(async (_id: string, credentialsEncrypted: string) => {
    record.credentialsEncrypted = credentialsEncrypted
    return true
  })
  const deps = {
    aliyunDriveOAuth: oauth,
    leases: createMemoryLeases(),
    storagesRepo: {
      get: async () => record,
      listEnabled: async () => [record],
      saveCredentials,
    } as unknown as Deps['storagesRepo'],
  }
  return { deps, record, credentials, saveCredentials }
}

describe('Aliyun Drive authorization', () => {
  it('seals the app and the sign-in into a grant the browser holds but cannot read', async () => {
    const { oauth } = fakeOAuth()
    const { started, completed } = await authorize(oauth)
    expect(started.transaction).not.toContain('app-secret-1')
    expect(completed.account).toBe('Owner')
    expect(completed.authorization).not.toContain('refresh-1')
    await expect(redeemAliyunDriveGrant(SECRET, completed.authorization)).resolves.toEqual({
      ...CLIENT,
      refreshToken: 'refresh-1',
    })
  })

  it('lets the storage form use the sign-in without spending its single-use refresh token', async () => {
    const { oauth } = fakeOAuth()
    const { completed } = await authorize(oauth)
    const draft = await openAliyunDriveDraftSession(SECRET, completed.authorization)
    await expect(draft.session.accessToken()).resolves.toBe('access-1')
    draft.session.invalidate()
    await expect(draft.session.accessToken()).resolves.toBe('access-1')
    expect(oauth.refresh).not.toHaveBeenCalled()
    await expect(
      openAliyunDriveDraftSession(SECRET, completed.authorization, Date.now() + 3 * 60 * 60 * 1000),
    ).rejects.toThrow('authorization expired')
    await expect(redeemAliyunDriveGrant(SECRET, 'not-a-grant')).rejects.toBeInstanceOf(AliyunDriveAuthorizationError)
  })

  it('refuses a callback that does not match the authorization Airtrove started', async () => {
    const { oauth } = fakeOAuth()
    const started = await startAliyunDriveAuthorization({ aliyunDriveOAuth: oauth }, SECRET, {
      client: CLIENT,
      redirectUri: REDIRECT_URI,
    })
    const state = new URL(started.authorizationUrl).searchParams.get('state') ?? undefined
    const base = {
      transaction: started.transaction,
      state,
      code: 'code-1',
      error: undefined,
      errorDescription: undefined,
      redirectUri: REDIRECT_URI,
    }
    const deps = { aliyunDriveOAuth: oauth }
    await expect(completeAliyunDriveAuthorization(deps, SECRET, { ...base, transaction: undefined })).rejects.toThrow(
      'expired or was started elsewhere',
    )
    await expect(completeAliyunDriveAuthorization(deps, SECRET, { ...base, state: 'other' })).rejects.toThrow(
      'does not match',
    )
    await expect(completeAliyunDriveAuthorization(deps, SECRET, { ...base, error: 'access_denied' })).rejects.toThrow(
      'declined',
    )
    await expect(completeAliyunDriveAuthorization(deps, SECRET, { ...base, code: undefined })).rejects.toThrow(
      'no authorization code',
    )
    await expect(completeAliyunDriveAuthorization(deps, SECRET, { ...base, code: 'bad' })).rejects.toBeInstanceOf(
      AliyunDriveAuthorizationError,
    )
    await expect(completeAliyunDriveAuthorization(deps, SECRET, { ...base }, started.expiresAt + 1)).rejects.toThrow(
      'expired',
    )
    oauth.redeemCode.mockRejectedValueOnce(new AliyunDriveOAuthError('Aliyun Drive refused the sign-in.'))
    await expect(completeAliyunDriveAuthorization(deps, SECRET, base)).rejects.toThrow('refused the sign-in')
    await expect(
      startAliyunDriveAuthorization({}, SECRET, { client: CLIENT, redirectUri: REDIRECT_URI }),
    ).rejects.toThrow('not configured')
  })

  it('saves the next refresh token each time it renews access', async () => {
    const { oauth } = fakeOAuth()
    const { deps, record, saveCredentials } = await storageWith(oauth)
    const session = createAliyunDriveSession(deps, SECRET, record.id, record.credentialsEncrypted)

    await expect(session.accessToken()).resolves.toBe('access-2')
    await expect(session.accessToken()).resolves.toBe('access-2')
    expect(oauth.refresh).toHaveBeenCalledTimes(1)
    expect(saveCredentials).toHaveBeenCalledTimes(1)
    await expect(decryptConnectorPayload(SECRET, record.credentialsEncrypted)).resolves.toMatchObject({
      refreshToken: 'refresh-2',
      accessToken: 'access-2',
    })

    // A fresh isolate (new cache entry) reuses the persisted fresh access token concurrently without re-rotating.
    const coldIsolateSession = createAliyunDriveSession(
      deps,
      SECRET,
      `${record.id}-cold-isolate`,
      record.credentialsEncrypted,
    )
    await expect(Promise.all([coldIsolateSession.accessToken(), coldIsolateSession.accessToken()])).resolves.toEqual([
      'access-2',
      'access-2',
    ])
    expect(oauth.refresh).toHaveBeenCalledTimes(1)

    // Invalidating while cold hydration is in flight must not resurrect the invalidated token.
    const raceSession = createAliyunDriveSession(deps, SECRET, `${record.id}-race`, record.credentialsEncrypted)
    const pendingRead = raceSession.accessToken()
    raceSession.invalidate()
    await expect(pendingRead).resolves.toBe('access-3')
    expect(oauth.refresh).toHaveBeenCalledTimes(2)

    // Concurrent calls when persisted credentials have no cached accessToken still only refresh once.
    const noTokenRecord = {
      ...record,
      id: `${record.id}-concurrent-miss`,
      credentialsEncrypted: await encryptConnectorPayload(SECRET, { ...CLIENT, refreshToken: 'refresh-3' }),
    }
    const noTokenDeps = {
      ...deps,
      storagesRepo: {
        get: async () => noTokenRecord,
        listEnabled: async () => [noTokenRecord],
        saveCredentials: async (_id: string, next: string) => {
          noTokenRecord.credentialsEncrypted = next
          return true
        },
      } as unknown as Deps['storagesRepo'],
    }
    const missSession = createAliyunDriveSession(
      noTokenDeps,
      SECRET,
      noTokenRecord.id,
      noTokenRecord.credentialsEncrypted,
    )
    await expect(Promise.all([missSession.accessToken(), missSession.accessToken()])).resolves.toEqual([
      'access-4',
      'access-4',
    ])
    expect(oauth.refresh).toHaveBeenCalledTimes(3)

    // Re-seed record with latest refresh token and verify explicit invalidation + cron rotation.
    record.credentialsEncrypted = noTokenRecord.credentialsEncrypted
    const syncedSession = createAliyunDriveSession(deps, SECRET, record.id, record.credentialsEncrypted)
    syncedSession.invalidate()
    await expect(syncedSession.accessToken()).resolves.toBe('access-5')
    expect(oauth.refresh).toHaveBeenLastCalledWith({ client: CLIENT, refreshToken: 'refresh-4' })

    await refreshAliyunDriveSessions(deps, SECRET)
    await expect(decryptConnectorPayload(SECRET, record.credentialsEncrypted)).resolves.toMatchObject({
      refreshToken: 'refresh-6',
    })
  })

  it('lends the access token for a while ahead, renewing it first when it would run out sooner', async () => {
    const { oauth } = fakeOAuth()
    const { deps, record } = await storageWith(oauth)
    const session = createAliyunDriveSession(deps, SECRET, `${record.id}-lease`, record.credentialsEncrypted)

    const first = await session.lease!(60 * 60 * 1000)
    expect(first.accessToken).toBe('access-2')
    expect(first.expiresAt).toBeGreaterThan(Date.now() + 60 * 60 * 1000)
    await expect(session.lease!(60 * 60 * 1000)).resolves.toEqual(first)
    expect(oauth.refresh).toHaveBeenCalledTimes(1)

    await expect(session.lease!(3 * 60 * 60 * 1000)).resolves.toMatchObject({ accessToken: 'access-3' })
    await expect(session.accessToken()).resolves.toBe('access-3')
  })

  it('asks for a new authorization once Aliyun Drive refuses the refresh token', async () => {
    const { oauth, revokeAll } = fakeOAuth()
    const { deps, record, saveCredentials } = await storageWith(oauth)
    revokeAll()
    const session = createAliyunDriveSession(deps, SECRET, `${record.id}-revoked`, record.credentialsEncrypted)
    await expect(session.accessToken()).rejects.toThrow('authorize the storage again')
    expect(saveCredentials).not.toHaveBeenCalled()
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {})
    await refreshAliyunDriveSessions(deps, SECRET)
    expect(errors).toHaveBeenCalledWith(expect.stringContaining('storage.aliyundrive.refresh.failed'))
    errors.mockRestore()
    await expect(refreshAliyunDriveSessions({ ...deps, aliyunDriveOAuth: undefined }, SECRET)).resolves.toBeUndefined()
  })

  it('refuses a stored sign-in that has neither an app nor an online API', async () => {
    const { oauth } = fakeOAuth()
    const { deps, record } = await storageWith(oauth)
    record.credentialsEncrypted = await encryptConnectorPayload(SECRET, { refreshToken: 'refresh-1' })
    const session = createAliyunDriveSession(deps, SECRET, `${record.id}-bare`, record.credentialsEncrypted)
    await expect(session.accessToken()).rejects.toThrow('not authorized')
  })
})

function relayDeps() {
  const fake = createFakeAliyunDrive()
  const relayFetch = (async (input: RequestInfo | URL, init?: RequestInit) =>
    (await fake.handle(new Request(input, init))) ?? new Response(null, { status: 404 })) as typeof fetch
  return { fake, deps: { aliyunDriveRelay: createAliyunDriveRelay(relayFetch) } }
}

describe('Aliyun Drive scanned through an online API', () => {
  it('follows the scan until it is confirmed, then seals the sign-in with the online API it came through', async () => {
    const { fake, deps } = relayDeps()
    const started = await startAliyunDriveScan(deps, SECRET, { relay: `${ALIYUNDRIVE_RELAY}/` })
    expect(started.qrCodeUrl).toMatch(/^https:\/\/openapi\.alipan\.com\/oauth\/qrcode\//u)
    expect(started.scan).not.toContain('sid-1')

    await expect(pollAliyunDriveScan(deps, SECRET, started.scan)).resolves.toEqual({ status: 'waiting' })
    fake.scan('sid-1', 'ScanSuccess')
    await expect(pollAliyunDriveScan(deps, SECRET, started.scan)).resolves.toEqual({ status: 'scanned' })
    fake.scan('sid-1', 'LoginSuccess')
    const authorized = await pollAliyunDriveScan(deps, SECRET, started.scan)
    if (authorized.status !== 'authorized') throw new Error('expected an authorized scan')
    expect(authorized.account).toBe('Owner')

    const credentials = await redeemAliyunDriveGrant(SECRET, authorized.authorization)
    expect(credentials).toEqual({ relay: ALIYUNDRIVE_RELAY, refreshToken: expect.any(String) })
    const draft = await openAliyunDriveDraftSession(SECRET, authorized.authorization)
    expect(draft.credentials).toEqual(credentials)
    expect(fake.spentRefreshTokens).toEqual([])
  })

  it('asks for a new code once the scan expired or the online API refused it', async () => {
    const { fake, deps } = relayDeps()
    const started = await startAliyunDriveScan(deps, SECRET, { relay: ALIYUNDRIVE_RELAY })
    fake.scan('sid-1', 'QRCodeExpired')
    await expect(pollAliyunDriveScan(deps, SECRET, started.scan)).rejects.toThrow('expired; show a new one')
    await expect(pollAliyunDriveScan(deps, SECRET, started.scan, started.expiresAt + 1)).rejects.toThrow(
      'expired; show a new one',
    )
    await expect(pollAliyunDriveScan(deps, SECRET, 'not-a-scan')).rejects.toBeInstanceOf(AliyunDriveAuthorizationError)
    await expect(startAliyunDriveScan(deps, SECRET, { relay: 'https://relay.unknown.test' })).rejects.toBeInstanceOf(
      AliyunDriveAuthorizationError,
    )
    await expect(startAliyunDriveScan({}, SECRET, { relay: ALIYUNDRIVE_RELAY })).rejects.toThrow('not configured')
  })

  it('renews a scanned storage through its online API and saves each newer sign-in', async () => {
    const { fake, deps: relay } = relayDeps()
    const started = await startAliyunDriveScan(relay, SECRET, { relay: ALIYUNDRIVE_RELAY })
    fake.scan('sid-1', 'LoginSuccess')
    const authorized = await pollAliyunDriveScan(relay, SECRET, started.scan)
    if (authorized.status !== 'authorized') throw new Error('expected an authorized scan')
    const credentials = await redeemAliyunDriveGrant(SECRET, authorized.authorization)
    const record = {
      id: 'scanned-storage',
      kind: 'aliyundrive',
      credentialsEncrypted: await encryptConnectorPayload(SECRET, credentials),
    } as StorageRecord
    const deps = {
      ...relay,
      leases: createMemoryLeases(),
      storagesRepo: {
        get: async () => record,
        listEnabled: async () => [record],
        saveCredentials: async (_id: string, sealed: string) => {
          record.credentialsEncrypted = sealed
          return true
        },
      } as unknown as Deps['storagesRepo'],
    }

    const session = createAliyunDriveSession(deps, SECRET, record.id, record.credentialsEncrypted)
    await expect(session.accessToken()).resolves.toEqual(expect.any(String))
    expect(fake.spentRefreshTokens).toEqual([credentials.refreshToken])
    const saved = (await decryptConnectorPayload(SECRET, record.credentialsEncrypted)) as { refreshToken: string }
    expect(saved).toMatchObject({ relay: ALIYUNDRIVE_RELAY })
    expect(saved.refreshToken).not.toBe(credentials.refreshToken)
  })
})
