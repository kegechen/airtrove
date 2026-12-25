import { ResourceConflictError, StaleWriteError } from '@server/kernel/errors'
import { decryptConnectorPayload, encryptConnectorPayload } from '@server/modules/platform/domain/connector-credentials'
import { createMemoryLeases } from '@server/modules/platform/testing'
import type { Deps } from '@server/modules/views/usecases/deps'
import { proSiteSettings } from '@server/test-support/site-settings'
import { DRIVE_REAUTHORIZATION_MESSAGE } from '@shared/types/storage'
import { describe, expect, it, vi } from 'vitest'
import type { AliyunDriveOAuth, CookieCloudClient, StorageRecord, ZpanOAuth } from '../ports'
import {
  AliyunDriveAuthorizationError,
  completeAliyunDriveAuthorization,
  startAliyunDriveAuthorization,
} from './aliyundrive-authorization'
import { resetCookieCloudRefreshCooldownForTest, syncCookieCloud } from './cookie-cloud'
import {
  beginDriveSignIn,
  checkDriveSignIn,
  driveApproval,
  driveSession,
  importDriveTokens,
} from './drive-authorization'
import {
  checkStorageHealth,
  createStorage,
  deleteStorage,
  getStorage,
  getStorageChoice,
  getStorageRouting,
  listStorageChoices,
  listStorageFolders,
  listStorages,
  parseStorageEtag,
  resolveStorageConfig,
  StorageValidationError,
  storageConfigOf,
  storageEtag,
  testStorageConnection,
  updateStorage,
  updateStorageRouting,
} from './storages'
import { completeZpanAuthorization, startZpanAuthorization, ZpanAuthorizationError } from './zpan-authorization'

const SECRET = '0123456789abcdef0123456789abcdef'
const REDIRECT_URI = 'https://app.test/api/storages/zpan/callback'

function fakeZpanOAuth(): ZpanOAuth {
  let authorizations = 0
  return {
    register: async () => {
      authorizations += 1
      return { clientId: `client-${authorizations}`, clientSecret: `client-secret-${authorizations}` }
    },
    authorizationUrl: async (endpoint, input) => `${endpoint}/api/auth/oauth2/authorize?state=${input.state}`,
    redeemCode: async () => ({
      accessToken: `access-${authorizations}`,
      refreshToken: `refresh-${authorizations}`,
      expiresAt: Date.now() + 900_000,
    }),
    refresh: async () => {
      throw new Error('not used')
    },
  }
}

async function authorizeZpan(deps: Deps, endpoint: string): Promise<string> {
  const started = await startZpanAuthorization(deps, SECRET, { endpoint, redirectUri: REDIRECT_URI })
  const completed = await completeZpanAuthorization(deps, SECRET, {
    transaction: started.transaction,
    state: new URL(started.authorizationUrl).searchParams.get('state') ?? undefined,
    code: 'code',
    error: undefined,
    errorDescription: undefined,
    redirectUri: REDIRECT_URI,
  })
  return completed.authorization
}

function fakeAliyunDriveOAuth(): AliyunDriveOAuth {
  let issued = 0
  return {
    authorizationUrl: (input) => `https://openapi.alipan.com/oauth/authorize?state=${input.state}`,
    redeemCode: async () => {
      issued += 1
      return {
        accessToken: `alipan-access-${issued}`,
        refreshToken: `alipan-refresh-${issued}`,
        expiresAt: Date.now() + 7_200_000,
        account: 'Owner',
      }
    },
    refresh: async () => {
      throw new Error('not used')
    },
  }
}

async function authorizeAliyunDrive(deps: Deps): Promise<string> {
  const redirectUri = 'https://app.test/api/storages/aliyundrive/callback'
  const started = await startAliyunDriveAuthorization(deps, SECRET, {
    client: { clientId: 'app-1', clientSecret: 'app-secret-1' },
    redirectUri,
  })
  const completed = await completeAliyunDriveAuthorization(deps, SECRET, {
    transaction: started.transaction,
    state: new URL(started.authorizationUrl).searchParams.get('state') ?? undefined,
    code: 'code',
    error: undefined,
    errorDescription: undefined,
    redirectUri,
  })
  return completed.authorization
}

function createInMemoryDeps() {
  const store = new Map<string, StorageRecord>()
  const probe = vi.fn(async () => undefined)
  const deps = {
    storagesRepo: {
      async list() {
        const items = [...store.values()].filter((r) => r.deletedAt === null)
        return { items, total: items.length }
      },
      async listEnabled() {
        return [...store.values()].filter((r) => r.isEnabled && r.deletedAt === null)
      },
      async get(id: string) {
        const record = store.get(id)
        return record && record.deletedAt === null ? record : null
      },
      async getEnabled(id: string) {
        const record = store.get(id)
        return record?.isEnabled && record.deletedAt === null ? record : null
      },
      async getDefault() {
        return [...store.values()].find((r) => r.isDefault && r.isEnabled && r.deletedAt === null) ?? null
      },
      async create(input: Parameters<NonNullable<Deps['storagesRepo']>['create']>[0]) {
        const record: StorageRecord = {
          ...input,
          healthStatus: 'unknown',
          healthMessage: null,
          healthCheckedAt: null,
          deletedAt: null,
        }
        store.set(record.id, record)
        return record
      },
      async update(
        id: string,
        expectedUpdatedAt: number,
        input: Parameters<NonNullable<Deps['storagesRepo']>['update']>[2],
      ) {
        const current = store.get(id)
        if (!current || current.deletedAt !== null || current.updatedAt !== expectedUpdatedAt) {
          return null
        }
        const updated: StorageRecord = {
          ...current,
          ...(Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as typeof input),
          updatedAt: Math.max(Date.now(), expectedUpdatedAt + 1),
        }
        store.set(id, updated)
        return updated
      },
      async softDelete(id: string, expectedUpdatedAt?: number) {
        const current = store.get(id)
        if (!current || current.deletedAt !== null) return false
        if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) return false
        store.set(id, { ...current, deletedAt: Date.now(), isDefault: false, isEnabled: false })
        return true
      },
      async saveCredentials(id: string, credentialsEncrypted: string, expected: string) {
        const current = store.get(id)
        if (current?.credentialsEncrypted !== expected) return false
        store.set(id, { ...current, credentialsEncrypted })
        return true
      },
      async setHealth(id: string, health: { status: 'online' | 'offline'; message: string; checkedAt: number }) {
        const current = store.get(id)
        if (!current || current.deletedAt !== null) return null
        const updated: StorageRecord = {
          ...current,
          healthStatus: health.status,
          healthMessage: health.message,
          healthCheckedAt: health.checkedAt,
        }
        store.set(id, updated)
        return updated
      },
    },
    storageGateways: {
      s3: {
        probe,
        createMultipartUpload: vi.fn(),
        presignUploadPart: vi.fn(),
        completeMultipartUpload: vi.fn(),
        abortMultipartUpload: vi.fn(),
      },
      zpan: {
        probe,
        createMultipartUpload: vi.fn(),
        presignUploadPart: vi.fn(),
        completeMultipartUpload: vi.fn(),
        abortMultipartUpload: vi.fn(),
      },
      google_drive: {
        probe,
        createMultipartUpload: vi.fn(),
        presignUploadPart: vi.fn(),
        completeMultipartUpload: vi.fn(),
        abortMultipartUpload: vi.fn(),
      },
      onedrive: {
        probe,
        createMultipartUpload: vi.fn(),
        presignUploadPart: vi.fn(),
        completeMultipartUpload: vi.fn(),
        abortMultipartUpload: vi.fn(),
      },
      aliyundrive: {
        probe,
        createMultipartUpload: vi.fn(),
        presignUploadPart: vi.fn(),
        completeMultipartUpload: vi.fn(),
        abortMultipartUpload: vi.fn(),
      },
    },
    zpanOAuth: fakeZpanOAuth(),
    aliyunDriveOAuth: fakeAliyunDriveOAuth(),
    siteSettings: proSiteSettings(),
  } as unknown as Deps
  return { deps, store, probe }
}

describe('storages usecases', () => {
  it('creates, updates with ETag, probes health, and soft-deletes storages without echoing credentials', async () => {
    const { deps, store, probe } = createInMemoryDeps()

    const created = await createStorage(deps, SECRET, {
      name: 'Main S3',
      kind: 's3',
      endpoint: 'https://s3.example.test/',
      bucket: 'media',
      region: 'us-east-1',
      prefix: '/media/',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_TEST', secretAccessKey: 'SECRET_TEST' },
    })

    expect(created.endpoint).toBe('https://s3.example.test')
    expect(created.prefix).toBe('media')
    expect(created.credentialsConfigured).toBe(true)
    expect(JSON.stringify(created)).not.toContain('AKIA_TEST')
    expect(JSON.stringify(created)).not.toContain('SECRET_TEST')
    expect(store.get(created.id)?.credentialsEncrypted).toMatch(/^v1\./)

    const etag = storageEtag(created)
    expect(parseStorageEtag(etag, created.id)).toBe(created.updatedAt)
    expect(parseStorageEtag('"wrong"', created.id)).toBeNull()

    await expect(
      updateStorage(deps, SECRET, created.id, created.updatedAt - 1, { name: 'Stale' }),
    ).rejects.toBeInstanceOf(StaleWriteError)

    const updated = await updateStorage(deps, SECRET, created.id, created.updatedAt, {
      name: 'Renamed S3',
      credentials: { accessKeyId: 'AKIA_NEW' },
    })
    expect(updated?.name).toBe('Renamed S3')

    const healthOnline = await checkStorageHealth(deps, SECRET, created.id)
    expect(healthOnline?.status).toBe('online')
    expect(probe).toHaveBeenCalledOnce()

    probe.mockRejectedValueOnce(new Error('Bucket denied'))
    const healthOffline = await checkStorageHealth(deps, SECRET, created.id)
    expect(healthOffline?.status).toBe('offline')
    expect(healthOffline?.message).toBe('Bucket denied')

    const listed = await listStorages(deps, { page: 1, pageSize: 20 })
    expect(listed.total).toBe(1)

    expect(await deleteStorage(deps, created.id)).toBe(true)
    expect(await getStorage(deps, created.id)).toBeNull()
  })

  it('takes new credentials for a storage whose saved ones were sealed with an earlier instance secret [spec: storages/new-credentials-after-new-secret]', async () => {
    const { deps, store } = createInMemoryDeps()
    const created = await createStorage(deps, SECRET, {
      name: 'Main S3',
      kind: 's3',
      endpoint: 'https://s3.example.test',
      bucket: 'media',
      region: 'us-east-1',
      prefix: '',
      isDefault: true,
      credentials: { accessKeyId: 'AKIA_OLD', secretAccessKey: 'SECRET_OLD' },
    })
    const newSecret = 'fedcba9876543210fedcba9876543210'

    const updated = await updateStorage(deps, newSecret, created.id, created.updatedAt, {
      credentials: { accessKeyId: 'AKIA_NEW', secretAccessKey: 'SECRET_NEW' },
    })
    expect(updated?.credentialsConfigured).toBe(true)
    expect(await decryptConnectorPayload(newSecret, store.get(created.id)?.credentialsEncrypted as string)).toEqual({
      accessKeyId: 'AKIA_NEW',
      secretAccessKey: 'SECRET_NEW',
    })

    const saved = store.get(created.id) as StorageRecord
    store.set(created.id, { ...saved, credentialsEncrypted: 'not-a-sealed-payload' })
    await expect(
      updateStorage(deps, newSecret, created.id, saved.updatedAt, { credentials: { accessKeyId: 'AKIA_NEXT' } }),
    ).rejects.toThrow('unsupported format')
  })

  it('supports setting, updating, preserving, clearing, and validating capacityBytes for S3 storages', async () => {
    const { deps } = createInMemoryDeps()

    const created = await createStorage(deps, SECRET, {
      name: 'Capped S3',
      kind: 's3',
      endpoint: 'https://s3.example.test',
      bucket: 'media',
      capacityBytes: 1_000_000_000_000,
      credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
    })
    expect(created.capacityBytes).toBe(1_000_000_000_000)

    const renamed = await updateStorage(deps, SECRET, created.id, created.updatedAt, { name: 'Renamed Capped S3' })
    expect(renamed?.capacityBytes).toBe(1_000_000_000_000)

    const resized = await updateStorage(deps, SECRET, created.id, renamed!.updatedAt, {
      capacityBytes: 2_000_000_000_000,
    })
    expect(resized?.capacityBytes).toBe(2_000_000_000_000)

    const cleared = await updateStorage(deps, SECRET, created.id, resized!.updatedAt, { capacityBytes: null })
    expect(cleared?.capacityBytes).toBeNull()

    await expect(
      createStorage(deps, SECRET, {
        name: 'Invalid S3',
        kind: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'media',
        capacityBytes: 0,
        credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      }),
    ).rejects.toBeInstanceOf(StorageValidationError)

    await expect(
      updateStorage(deps, SECRET, created.id, cleared!.updatedAt, { capacityBytes: -100 }),
    ).rejects.toBeInstanceOf(StorageValidationError)

    await expect(
      createStorage(deps, SECRET, {
        name: 'GDrive with limit',
        kind: 'google_drive',
        capacityBytes: 500_000_000_000,
        credentials: { clientId: 'cid', clientSecret: 'csec', refreshToken: 'rtok' },
      }),
    ).rejects.toBeInstanceOf(StorageValidationError)

    const gdrive = await createStorage(deps, SECRET, {
      name: 'GDrive',
      kind: 'google_drive',
      credentials: { clientId: 'cid', clientSecret: 'csec', refreshToken: 'rtok' },
    })
    expect(gdrive.capacityBytes).toBeNull()

    await expect(
      updateStorage(deps, SECRET, gdrive.id, gdrive.updatedAt, { capacityBytes: 500_000_000_000 }),
    ).rejects.toBeInstanceOf(StorageValidationError)
  })

  it('supports zpan, google_drive, and onedrive defaults, encrypted credentials, and merge-patch updates', async () => {
    const { deps, store, probe } = createInMemoryDeps()

    const zpan = await createStorage(deps, SECRET, {
      name: 'My ZPan',
      kind: 'zpan',
      endpoint: 'https://drive.zpan.space/',
      prefix: '/downloads/',
      credentials: { authorization: await authorizeZpan(deps, 'https://drive.zpan.space') },
    })
    expect(zpan.endpoint).toBe('https://drive.zpan.space')
    expect(zpan.bucket).toBe('default')
    expect(JSON.stringify(zpan)).not.toContain('refresh-1')
    expect(store.get(zpan.id)?.credentialsEncrypted).toMatch(/^v1\./)

    const gdrive = await createStorage(deps, SECRET, {
      name: 'My GDrive',
      kind: 'google_drive',
      credentials: {
        clientId: 'gd-cid',
        clientSecret: 'gd-csec',
        refreshToken: 'gd-rtok',
      },
    })
    expect(gdrive.endpoint).toBe('https://www.googleapis.com')
    expect(gdrive.bucket).toBe('root')
    expect(JSON.stringify(gdrive)).not.toContain('gd-rtok')

    const onedrive = await createStorage(deps, SECRET, {
      name: 'My OneDrive',
      kind: 'onedrive',
      credentials: {
        clientId: 'od-cid',
        refreshToken: 'od-rtok',
        tenantId: 'consumers',
      },
    })
    expect(onedrive.endpoint).toBe('https://graph.microsoft.com')
    expect(onedrive.bucket).toBe('me/drive')
    expect(JSON.stringify(onedrive)).not.toContain('od-rtok')

    const updatedOd = await updateStorage(deps, SECRET, onedrive.id, onedrive.updatedAt, {
      name: 'Work OneDrive',
      credentials: { tenantId: '', clientSecret: 'od-csec' },
    })
    expect(updatedOd?.name).toBe('Work OneDrive')

    await checkStorageHealth(deps, SECRET, zpan.id)
    await checkStorageHealth(deps, SECRET, gdrive.id)
    await checkStorageHealth(deps, SECRET, onedrive.id)
    expect(probe).toHaveBeenCalledTimes(3)
    expect(probe).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ session: expect.objectContaining({ accessToken: expect.any(Function) }) }),
    )
    expect(probe).toHaveBeenNthCalledWith(2, expect.not.objectContaining({ session: expect.anything() }))
  })

  it('gives every user the enabled storages as choices without connection details', async () => {
    const { deps } = createInMemoryDeps()
    const shared = await createStorage(deps, SECRET, {
      name: 'Shared ZPan',
      kind: 'zpan',
      endpoint: 'https://drive.zpan.space',
      isDefault: true,
      credentials: { authorization: await authorizeZpan(deps, 'https://drive.zpan.space') },
    })
    const disabled = await createStorage(deps, SECRET, {
      name: 'Disabled ZPan',
      kind: 'zpan',
      endpoint: 'https://drive.zpan.space',
      isEnabled: false,
      credentials: { authorization: await authorizeZpan(deps, 'https://drive.zpan.space') },
    })
    const choice = {
      id: shared.id,
      name: 'Shared ZPan',
      kind: 'zpan',
      isDefault: true,
      isEnabled: true,
      healthStatus: 'unknown',
    }

    await expect(listStorageChoices(deps)).resolves.toEqual([choice])
    await expect(getStorageChoice(deps, shared.id)).resolves.toEqual(choice)
    await expect(getStorageChoice(deps, disabled.id)).resolves.toBeNull()
  })

  it('keeps a ZPan storage’s tokens on an edit, replaces them on re-authorization, and asks for one on a move', async () => {
    const { deps, store } = createInMemoryDeps()
    await expect(
      createStorage(deps, SECRET, {
        name: 'ZPan',
        kind: 'zpan',
        endpoint: 'https://drive.zpan.space',
        credentials: {},
      }),
    ).rejects.toThrow(ZpanAuthorizationError)

    const created = await createStorage(deps, SECRET, {
      name: 'ZPan',
      kind: 'zpan',
      endpoint: 'https://drive.zpan.space',
      credentials: { authorization: await authorizeZpan(deps, 'https://drive.zpan.space') },
    })
    const stored = () => decryptConnectorPayload(SECRET, store.get(created.id)?.credentialsEncrypted ?? '')
    await expect(stored()).resolves.toEqual({
      clientId: 'client-1',
      clientSecret: 'client-secret-1',
      refreshToken: 'refresh-1',
    })

    const rotated = (await stored()) as Record<string, string>
    await deps.storagesRepo?.saveCredentials(
      created.id,
      await encryptConnectorPayload(SECRET, { ...rotated, refreshToken: 'refresh-rotated' }),
      store.get(created.id)!.credentialsEncrypted,
    )
    const renamed = await updateStorage(deps, SECRET, created.id, created.updatedAt, { name: 'Family ZPan' })
    await expect(stored()).resolves.toMatchObject({ refreshToken: 'refresh-rotated' })

    await expect(
      updateStorage(deps, SECRET, created.id, renamed?.updatedAt ?? 0, { endpoint: 'https://other.zpan.test' }),
    ).rejects.toThrow('authorized again')

    const reauthorized = await updateStorage(deps, SECRET, created.id, renamed?.updatedAt ?? 0, {
      endpoint: 'https://other.zpan.test',
      credentials: { authorization: await authorizeZpan(deps, 'https://other.zpan.test') },
    })
    expect(reauthorized?.endpoint).toBe('https://other.zpan.test')
    await expect(stored()).resolves.toEqual({
      clientId: 'client-2',
      clientSecret: 'client-secret-2',
      refreshToken: 'refresh-2',
    })

    await expect(
      updateStorage(deps, SECRET, created.id, reauthorized?.updatedAt ?? 0, {
        credentials: { authorization: await authorizeZpan(deps, 'https://drive.zpan.space') },
      }),
    ).rejects.toThrow('not https://other.zpan.test')
  })
  it('keeps an Aliyun Drive storage’s tokens on an edit, replaces them on re-authorization, and needs one to save', async () => {
    const { deps, store, probe } = createInMemoryDeps()
    await expect(createStorage(deps, SECRET, { name: 'Alipan', kind: 'aliyundrive', credentials: {} })).rejects.toThrow(
      AliyunDriveAuthorizationError,
    )

    const draft = await authorizeAliyunDrive(deps)
    await expect(
      testStorageConnection(deps, SECRET, { kind: 'aliyundrive', credentials: { authorization: draft } }),
    ).resolves.toMatchObject({ status: 'online' })
    expect(probe).toHaveBeenLastCalledWith(
      expect.objectContaining({
        kind: 'aliyundrive',
        endpoint: 'https://openapi.alipan.com',
        bucket: 'resource',
        credentials: { clientId: 'app-1', clientSecret: 'app-secret-1', refreshToken: 'alipan-refresh-1' },
      }),
    )

    const created = await createStorage(deps, SECRET, {
      name: 'Alipan',
      kind: 'aliyundrive',
      credentials: { authorization: draft },
    })
    expect(created.bucket).toBe('resource')
    expect(JSON.stringify(created)).not.toContain('alipan-refresh-1')
    const stored = () => decryptConnectorPayload(SECRET, store.get(created.id)?.credentialsEncrypted ?? '')
    await expect(stored()).resolves.toEqual({
      clientId: 'app-1',
      clientSecret: 'app-secret-1',
      refreshToken: 'alipan-refresh-1',
    })

    const renamed = await updateStorage(deps, SECRET, created.id, created.updatedAt, { name: 'Family Alipan' })
    await expect(stored()).resolves.toMatchObject({ refreshToken: 'alipan-refresh-1' })

    const reauthorized = await updateStorage(deps, SECRET, created.id, renamed?.updatedAt ?? 0, {
      credentials: { authorization: await authorizeAliyunDrive(deps) },
    })
    expect(reauthorized?.name).toBe('Family Alipan')
    await expect(stored()).resolves.toMatchObject({ refreshToken: 'alipan-refresh-2' })

    await deps.storagesRepo?.saveCredentials(
      created.id,
      await encryptConnectorPayload(SECRET, { relay: 'https://api.oplist.org', refreshToken: 'relay-refresh' }),
      store.get(created.id)!.credentialsEncrypted,
    )
    await expect(checkStorageHealth(deps, SECRET, created.id)).resolves.toMatchObject({ status: 'online' })
    expect(probe).toHaveBeenLastCalledWith(
      expect.objectContaining({
        credentials: { relay: 'https://api.oplist.org', refreshToken: 'relay-refresh' },
        session: expect.objectContaining({ accessToken: expect.any(Function) }),
      }),
    )

    await deps.storagesRepo?.saveCredentials(
      created.id,
      await encryptConnectorPayload(SECRET, { clientId: 'app-1', clientSecret: 'app-secret-1' }),
      store.get(created.id)!.credentialsEncrypted,
    )
    await expect(checkStorageHealth(deps, SECRET, created.id)).resolves.toMatchObject({
      status: 'offline',
      message: 'The Aliyun Drive storage is not authorized; authorize it again in Admin › Storages.',
    })
  })
})

describe('listing the folders of a drive the storage form has not saved', () => {
  it("asks the kind's gateway with the draft credentials and the drive it will save into", async () => {
    const listFolders = vi.fn(async () => [{ name: 'Movies', locator: 'f-movies' }])
    const configs: unknown[] = []
    const deps = {
      storageGateways: {
        google_drive: {
          listFolders: async (config: unknown, input: unknown) => {
            configs.push({ config, input })
            return listFolders()
          },
        },
      },
      siteSettings: proSiteSettings(),
    } as unknown as Deps

    const listing = await listStorageFolders(deps, SECRET, {
      kind: 'google_drive',
      parent: 'f-parent',
      credentials: { clientId: 'gd-client', clientSecret: 'gd-secret', refreshToken: 'gd-refresh' },
    })

    expect(listing).toEqual({ items: [{ name: 'Movies', locator: 'f-movies' }], authorization: null })
    expect(configs).toEqual([
      {
        config: {
          kind: 'google_drive',
          endpoint: 'https://www.googleapis.com',
          bucket: 'root',
          region: 'auto',
          prefix: null,
          credentials: { clientId: 'gd-client', clientSecret: 'gd-secret', refreshToken: 'gd-refresh' },
          options: { forcePathStyle: true },
        },
        input: { parent: 'f-parent' },
      },
    ])
  })

  it('lists a ZPan workspace through the grant and hands back the authorization as it now stands', async () => {
    const endpoint = 'https://drive.zpan.space'
    const deps = {
      ...createInMemoryDeps().deps,
      zpanOAuth: {
        register: async () => ({ clientId: 'client-1', clientSecret: 'client-secret-1' }),
        authorizationUrl: async (origin: string, input: { state: string }) =>
          `${origin}/api/auth/oauth2/authorize?state=${input.state}`,
        redeemCode: async () => ({ accessToken: 'a', refreshToken: 'refresh-1', expiresAt: Date.now() + 900_000 }),
        refresh: async () => ({ accessToken: 'access-2', refreshToken: 'refresh-2', expiresAt: Date.now() + 900_000 }),
      } satisfies ZpanOAuth,
      storageGateways: {
        zpan: {
          listFolders: async (config: { session?: { accessToken(): Promise<string> } }) => {
            expect(await config.session?.accessToken()).toBe('access-2')
            return [{ name: 'Movies', locator: 'Movies' }]
          },
        },
      },
    } as unknown as Deps

    const authorization = await authorizeZpan(deps, endpoint)
    const listing = await listStorageFolders(deps, SECRET, {
      kind: 'zpan',
      endpoint,
      parent: '',
      credentials: { authorization },
    })

    expect(listing.items).toEqual([{ name: 'Movies', locator: 'Movies' }])
    const renewed = (await decryptConnectorPayload(SECRET, listing.authorization ?? '')) as Record<string, unknown>
    expect(renewed).toMatchObject({ purpose: 'zpan-grant', refreshToken: 'refresh-2' })
  })

  it('refuses a kind that cannot list folders, and a ZPan drive with no authorization', async () => {
    const deps = {
      ...createInMemoryDeps().deps,
      storageGateways: { ...createInMemoryDeps().deps.storageGateways, zpan: { listFolders: async () => [] } },
    } as unknown as Deps
    await expect(
      listStorageFolders(deps, SECRET, {
        kind: 's3',
        parent: '',
        credentials: { accessKeyId: 'a', secretAccessKey: 'b' },
      }),
    ).rejects.toThrow('This storage cannot list its folders.')
    await expect(
      listStorageFolders(deps, SECRET, {
        kind: 'zpan',
        endpoint: 'https://drive.zpan.space',
        parent: '',
        credentials: {},
      }),
    ).rejects.toThrow('Authorize Airtrove in ZPan before saving the storage.')
  })

  it('lists folders for an existing saved storage using stored credentials', async () => {
    const { deps } = createInMemoryDeps()
    const listFolders = vi.fn(async () => [{ name: 'Cinema', locator: 'Cinema' }])
    const depsWithGateway = {
      ...deps,
      storageGateways: { ...deps.storageGateways, onedrive: { listFolders } },
    } as unknown as Deps

    const saved = await createStorage(depsWithGateway, SECRET, {
      name: 'OneDrive Saved',
      kind: 'onedrive',
      bucket: 'me/drive',
      credentials: { clientId: 'cid', refreshToken: 'rt' },
    })

    const listing = await listStorageFolders(depsWithGateway, SECRET, {
      storageId: saved.id,
      kind: 'onedrive',
      parent: '',
    })
    expect(listing).toEqual({ items: [{ name: 'Cinema', locator: 'Cinema' }], authorization: null })
    expect(listFolders).toHaveBeenCalledOnce()

    await expect(
      listStorageFolders(depsWithGateway, SECRET, {
        storageId: '01950000-0000-7000-8000-000000009999',
        kind: 'onedrive',
        parent: '',
      }),
    ).rejects.toThrow('Storage not found.')
  })

  it('lists a saved storage only at its own address and refuses another endpoint', async () => {
    const { deps } = createInMemoryDeps()
    const configs: Array<{ config: unknown; input: unknown }> = []
    const listFolders = vi.fn(async (config: unknown, input: unknown) => {
      configs.push({ config, input })
      return [{ name: 'Cinema', locator: 'Cinema' }]
    })
    const depsWithGateway = {
      ...deps,
      storageGateways: { ...deps.storageGateways, onedrive: { listFolders } },
    } as unknown as Deps

    const saved = await createStorage(depsWithGateway, SECRET, {
      name: 'OneDrive Saved',
      kind: 'onedrive',
      bucket: 'me/drive',
      credentials: { clientId: 'cid', refreshToken: 'rt' },
    })

    const listing = await listStorageFolders(depsWithGateway, SECRET, {
      storageId: saved.id,
      kind: 'onedrive',
      endpoint: 'https://graph.microsoft.com/',
      parent: '',
    })
    expect(listing).toEqual({ items: [{ name: 'Cinema', locator: 'Cinema' }], authorization: null })
    expect(configs).toEqual([
      {
        config: expect.objectContaining({ endpoint: 'https://graph.microsoft.com' }),
        input: { parent: '' },
      },
    ])

    await expect(
      listStorageFolders(depsWithGateway, SECRET, {
        storageId: saved.id,
        kind: 'onedrive',
        endpoint: 'https://elsewhere.example.test',
        parent: '',
      }),
    ).rejects.toThrow('This storage moved to another address. Authorize it again to browse its folders.')
    expect(listFolders).toHaveBeenCalledOnce()
  })

  it('normalizes, merges, clears, and validates per-storage directories', async () => {
    const { deps } = createInMemoryDeps()
    const created = await createStorage(deps, SECRET, {
      name: 'Dirs S3',
      kind: 's3',
      endpoint: 'https://s3.example.test',
      bucket: 'media',
      directories: { movie: '/Cinema/', tv: 'Series', ebook: 'Books', audiobook: 'Books' },
      credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
    })
    expect(created.directories).toEqual({ movie: 'Cinema', ebook: 'Books', audiobook: 'Books' })

    const updated = await updateStorage(deps, SECRET, created.id, created.updatedAt, {
      directories: { movie: null, music: 'Tunes' },
    })
    expect(updated?.directories).toEqual({ music: 'Tunes', ebook: 'Books', audiobook: 'Books' })

    const cleared = await updateStorage(deps, SECRET, created.id, updated!.updatedAt, {
      directories: null,
    })
    expect(cleared?.directories).toEqual({})

    await expect(
      updateStorage(deps, SECRET, created.id, cleared!.updatedAt, {
        directories: { movie: '../escape' },
      }),
    ).rejects.toBeInstanceOf(StorageValidationError)

    await expect(
      updateStorage(deps, SECRET, created.id, cleared!.updatedAt, {
        directories: { music: 'Audio', audiobook: 'audio' },
      }),
    ).rejects.toBeInstanceOf(StorageValidationError)
  })

  it('reads, updates, validates, and clears storage routing rules', async () => {
    const { deps } = createInMemoryDeps()
    const settingsMap = new Map<string, unknown>()
    const siteSettings = {
      ...deps.siteSettings,
      get: async (key: string) => settingsMap.get(key) ?? null,
      set: async (key: string, value: unknown) => {
        settingsMap.set(key, value)
      },
      delete: async (keys: string[]) => {
        for (const key of keys) settingsMap.delete(key)
      },
    }
    const routingDeps = { ...deps, siteSettings } as unknown as Deps

    expect(await getStorageRouting({ ...deps, siteSettings: undefined } as unknown as Deps)).toEqual({})
    expect(await getStorageRouting(routingDeps)).toEqual({})

    const storage = await createStorage(routingDeps, SECRET, {
      name: 'Music S3',
      kind: 's3',
      endpoint: 'https://s3.example.test',
      bucket: 'music',
      credentials: { accessKeyId: 'ak', secretAccessKey: 'sk' },
    })

    expect(await updateStorageRouting(routingDeps, { music: storage.id, movie: null })).toEqual({
      music: storage.id,
    })
    expect(await getStorageRouting(routingDeps)).toEqual({ music: storage.id })

    await expect(
      updateStorageRouting(routingDeps, { ebook: '01950000-0000-7000-8000-000000009999' }),
    ).rejects.toBeInstanceOf(StorageValidationError)

    expect(await updateStorageRouting(routingDeps, { music: null })).toEqual({})
    expect(await getStorageRouting(routingDeps)).toEqual({})
  })

  it('persists Google Drive folderPath and clears it when reset to root', async () => {
    const { deps } = createInMemoryDeps()
    const created = await createStorage(deps, SECRET, {
      name: 'Archive Drive',
      kind: 'google_drive',
      bucket: 'folder_123',
      folderPath: '/Media / Archive/',
      credentials: { clientId: 'cid', clientSecret: 'csec', refreshToken: 'rt' },
    })
    expect(created.folderPath).toBe('Media / Archive')

    const reset = await updateStorage(deps, SECRET, created.id, created.updatedAt, {
      bucket: 'root',
      folderPath: null,
    })
    expect(reset?.bucket).toBe('root')
    expect(reset?.folderPath).toBeUndefined()
  })
})

describe('testing a storage connection with unsaved credentials', () => {
  it('probes the gateway with the draft credentials and reports success', async () => {
    const { deps, probe } = createInMemoryDeps()
    const result = await testStorageConnection(deps, SECRET, {
      kind: 's3',
      endpoint: 'https://s3.example.test',
      bucket: 'media',
      credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
    })
    expect(result).toEqual({ status: 'online', message: 'Connection check succeeded.' })
    expect(probe).toHaveBeenCalledWith({
      kind: 's3',
      endpoint: 'https://s3.example.test',
      bucket: 'media',
      region: 'auto',
      prefix: null,
      credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      options: { forcePathStyle: true },
    })
  })

  it('names an S3 refusal, a missing bucket, and an unreachable endpoint', async () => {
    const { deps, probe } = createInMemoryDeps()
    const input = {
      kind: 's3' as const,
      endpoint: 'https://s3.example.test',
      bucket: 'media',
      credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
    }
    probe.mockRejectedValueOnce(Object.assign(new Error('refused'), { status: 403 }))
    await expect(testStorageConnection(deps, SECRET, input)).rejects.toThrow(
      'Access denied: the access key, secret, or endpoint was refused.',
    )
    probe.mockRejectedValueOnce(Object.assign(new Error('missing'), { status: 404 }))
    await expect(testStorageConnection(deps, SECRET, input)).rejects.toThrow(
      'The bucket was not found at that endpoint.',
    )
    probe.mockRejectedValueOnce(new Error('ECONNREFUSED'))
    await expect(testStorageConnection(deps, SECRET, input)).rejects.toThrow('ECONNREFUSED')
  })

  it('names refused credentials for a drive', async () => {
    const { deps, probe } = createInMemoryDeps()
    const input = {
      kind: 'google_drive' as const,
      credentials: { clientId: 'cid', clientSecret: 'csec', refreshToken: 'rt' },
    }
    probe.mockRejectedValueOnce(Object.assign(new Error('bad token'), { status: 401 }))
    await expect(testStorageConnection(deps, SECRET, input)).rejects.toThrow('The credentials were refused.')

    probe.mockRejectedValueOnce(Object.assign(new Error('missing folder'), { status: 404 }))
    await expect(testStorageConnection(deps, SECRET, input)).rejects.toThrow('The folder or drive was not found.')

    probe.mockRejectedValueOnce(Object.assign(new Error('rate limited'), { status: 429 }))
    await expect(testStorageConnection(deps, SECRET, input)).rejects.toThrow('rate limited')
  })

  it('names an S3 endpoint that answered with another status', async () => {
    const { deps, probe } = createInMemoryDeps()
    probe.mockRejectedValueOnce(Object.assign(new Error('slow'), { status: 500 }))
    await expect(
      testStorageConnection(deps, SECRET, {
        kind: 's3',
        endpoint: 'https://s3.example.test',
        bucket: 'media',
        credentials: { accessKeyId: 'AKIA', secretAccessKey: 'SECRET' },
      }),
    ).rejects.toThrow('The storage did not answer (HTTP 500).')
  })
})

describe('drive accounts', () => {
  it('[spec: cloud-drives/device] limits device approval to one service and renews the stored grant', async () => {
    const { deps, store, probe } = createInMemoryDeps()
    const client = { kind: 'baidu' as const, clientId: 'app', clientSecret: 'private-secret' }
    await expect(beginDriveSignIn(deps, SECRET, client)).rejects.toThrow('unavailable')
    let approved = false
    const refresh = vi.fn(async () => ({
      accessToken: 'rotated',
      refreshToken: 'next',
      expiresAt: Date.now() + 900_000,
    }))
    const authorized = {
      ...deps,
      leases: createMemoryLeases(),
      storageGateways: {
        ...deps.storageGateways,
        baidu: {
          ...deps.storageGateways!.s3!,
          deviceAuth: {
            start: async () => ({
              interval: 5,
              expiresIn: 1200,
              state: { deviceCode: 'private-code' },
              userCode: '1234',
            }),
            check: async () =>
              approved
                ? { accessToken: 'draft-access', refreshToken: 'original', expiresAt: Date.now() + 900_000 }
                : ('waiting' as const),
            refresh,
          },
        },
      },
    }
    const pair = { ...client, accessToken: 'private-access', refreshToken: 'private-refresh' }
    await expect(importDriveTokens(authorized, SECRET, pair)).rejects.toThrow('unavailable')
    const imported = await importDriveTokens(
      {
        ...authorized,
        storageGateways: {
          ...authorized.storageGateways,
          baidu: {
            ...authorized.storageGateways.baidu,
            deviceAuth: { ...authorized.storageGateways.baidu.deviceAuth, importTokens: refresh },
          },
        },
      },
      SECRET,
      pair,
    )
    expect(JSON.stringify(imported)).not.toContain('private-')
    expect((await driveApproval(SECRET, 'baidu', imported)).credentials.refreshToken).toBe('next')
    refresh.mockClear()
    const before = Date.now()
    const started = await beginDriveSignIn(authorized, SECRET, client)
    expect(started.expiresAt - before).toBeLessThan(601_000)
    expect(JSON.stringify(started)).not.toContain('private-')
    await expect(checkDriveSignIn(authorized, SECRET, 'bad')).rejects.toThrow('expired')
    await expect(checkDriveSignIn(authorized, SECRET, started.scan)).resolves.toEqual({ status: 'waiting' })
    approved = true
    const result = await checkDriveSignIn(authorized, SECRET, started.scan)
    expect(result.status).toBe('authorized')
    if (!result.authorization) throw new Error('missing approval')
    const credentials = { authorization: result.authorization }
    await expect(driveApproval(SECRET, '115', credentials)).rejects.toThrow('again')
    await expect(driveApproval(SECRET, 'baidu', {})).rejects.toThrow('again')
    await expect(checkDriveSignIn(authorized, SECRET, result.authorization)).rejects.toThrow('expired')
    const draft = { name: 'Films', kind: client.kind, endpoint: 'https://foreign.test', credentials }
    await testStorageConnection(authorized, SECRET, draft)
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({
        endpoint: 'https://pan.baidu.com',
        credentials: { driveSession: 'draft-access' },
      }),
    )
    const created = await createStorage(authorized, SECRET, draft)
    expect(JSON.stringify(created)).not.toContain('private-secret')
    const { config } = await resolveStorageConfig(authorized, SECRET, created.id)
    expect(config.credentials).toEqual({ driveSession: 'rotated' })
    expect(refresh).toHaveBeenCalledWith(client, 'original')
    expect(await decryptConnectorPayload(SECRET, store.get(created.id)!.credentialsEncrypted)).toMatchObject({
      clientId: 'app',
      clientSecret: 'private-secret',
      refreshToken: 'next',
      accessToken: 'rotated',
      accessTokenExpiresAt: expect.any(Number),
    })
    const state = await config.uploadState!.seal({ private: 'signed' })
    expect(state).not.toContain('signed')
    expect(await config.uploadState!.open(state)).toEqual({ private: 'signed' })
    const updated = await updateStorage(authorized, SECRET, created.id, created.updatedAt, {
      credentials: { authorization: result.authorization },
    })
    expect(updated?.credentialsConfigured).toBe(true)
    expect((await resolveStorageConfig(authorized, SECRET, created.id)).config.credentials).toEqual({
      driveSession: 'rotated',
    })
    expect(refresh).toHaveBeenCalledTimes(2)
    await authorized.storagesRepo!.saveCredentials(
      created.id,
      await encryptConnectorPayload(SECRET, {}),
      store.get(created.id)!.credentialsEncrypted,
    )
    await expect(
      driveSession(authorized, SECRET, created.id, 'baidu', store.get(created.id)!.credentialsEncrypted).accessToken(),
    ).rejects.toThrow('Sign in')
  })
  it('binds personal tokens to a fixed host, and only replaces credentials on demand', async () => {
    const { deps } = createInMemoryDeps()
    const input = {
      kind: 'pikpak' as const,
      name: 'Library',
      endpoint: 'https://other.test',
      credentials: { personalAccessToken: '  private  ', clientId: 'wrong-provider', refreshToken: 'ignored' },
    }
    for (const driveSession of ['', 'bad\nheader'])
      await expect(
        createStorage(deps, SECRET, { ...input, credentials: { personalAccessToken: driveSession } }),
      ).rejects.toThrow('Sign in')
    const created = await createStorage(deps, SECRET, input)
    expect(created.endpoint).toBe('https://mypikpak.com')
    const updated = await updateStorage(deps, SECRET, created.id, created.updatedAt, {
      name: 'Library 2',
      endpoint: 'https://other.test',
    })
    expect(updated?.endpoint).toBe(created.endpoint)
    expect((await resolveStorageConfig(deps, SECRET, created.id)).config.credentials).toEqual({
      driveSession: 'private',
    })
    await updateStorage(deps, SECRET, created.id, updated!.updatedAt, {
      credentials: { personalAccessToken: 'second' },
    })
    expect((await resolveStorageConfig(deps, SECRET, created.id)).config.credentials).toEqual({
      driveSession: 'second',
    })
  })
})

it('[spec: cloud-drives/device] expires the scan at its deadline and limits the time to redeem approval', async () => {
  const { deps } = createInMemoryDeps()
  const client = { kind: '115' as const, clientId: 'app' }
  const now = Date.now()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const check = vi.fn(async () => ({ accessToken: 'access', refreshToken: 'secret', expiresAt: now + 3600_000 }))
  const authorized = {
    ...deps,
    storageGateways: {
      '115': {
        ...deps.storageGateways!.s3!,
        deviceAuth: {
          start: async () => ({ interval: 2, expiresIn: 180, state: { deviceCode: 'code' } }),
          check,
          refresh: vi.fn(),
        },
      },
    },
  }
  try {
    const scan = await beginDriveSignIn(authorized, SECRET, client)
    expect(scan.expiresAt).toBe(now + 180_000)
    const result = await checkDriveSignIn(authorized, SECRET, scan.scan)
    const draft = await driveApproval(SECRET, client.kind, { authorization: result.authorization })
    expect(draft.credentials).toMatchObject({ clientId: 'app', refreshToken: 'secret' })
    clock.mockReturnValue(scan.expiresAt)
    await expect(checkDriveSignIn(authorized, SECRET, scan.scan)).rejects.toThrow('expired')
    expect(check).toHaveBeenCalledTimes(1)
    clock.mockReturnValue(now + 600_000)
    await expect(driveApproval(SECRET, client.kind, { authorization: result.authorization })).rejects.toThrow(
      'Authorize',
    )
  } finally {
    clock.mockRestore()
  }
})

it('rejects a removed account or a partial grant during a session rotation', async () => {
  const { deps, store } = createInMemoryDeps()
  const bound = { ...deps, leases: createMemoryLeases() }
  const session = driveSession(bound, SECRET, 'unknown', '115', '')
  await expect(session.accessToken()).rejects.toBeInstanceOf(ResourceConflictError)
  await expect(session.accessToken()).rejects.toThrow('The 115 storage no longer exists.')
  const created = await createTest115(deps)
  for (const credentials of [{ clientId: 'app' }, { refreshToken: 'grant' }]) {
    store.get(created.id)!.credentialsEncrypted = await encryptConnectorPayload(SECRET, credentials)
    const raw = driveSession(bound, SECRET, created.id, '115', store.get(created.id)!.credentialsEncrypted)
    await expect(raw.accessToken()).rejects.toThrow('Sign in to the drive again.')
  }
})

it('probes and stores the same fixed drive endpoint for a token and permits an ordinary rename', async () => {
  const { deps, probe } = createInMemoryDeps()
  const adapter = { ...deps, storageGateways: { ...deps.storageGateways, pikpak: deps.storageGateways!.s3! } }
  const draft = { kind: 'pikpak' as const, name: 'Movie', credentials: { personalAccessToken: 'authorized' } }
  await testStorageConnection(adapter, SECRET, draft)
  expect(probe).toHaveBeenCalledWith(
    expect.objectContaining({ credentials: { driveSession: 'authorized' }, endpoint: 'https://mypikpak.com' }),
  )
  const saved = await createStorage(adapter, SECRET, draft)
  const renamed = await updateStorage(adapter, SECRET, saved.id, saved.updatedAt, { name: 'Films' })
  expect(renamed).toMatchObject({ name: 'Films', endpoint: 'https://mypikpak.com' })
  expect((await resolveStorageConfig(adapter, SECRET, saved.id)).config.credentials).toEqual({
    driveSession: 'authorized',
  })
  await expect(
    createStorage(adapter, SECRET, { ...draft, credentials: { personalAccessToken: 'bad\nheader' } }),
  ).rejects.toMatchObject({ field: 'credentials.personalAccessToken' })
})

it('normalizes compatible endpoints and clears only optional credential fields', async () => {
  const { deps, probe } = createInMemoryDeps()
  const draft = {
    kind: 's3' as const,
    name: 'Films',
    credentials: { accessKeyId: 'id', secretAccessKey: 'secret', sessionToken: 'temp' },
  }
  await testStorageConnection(deps, SECRET, draft)
  expect(probe).toHaveBeenCalledWith(expect.objectContaining({ endpoint: '' }))
  const saved = await createStorage(deps, SECRET, { ...draft, endpoint: '  https://store.test///  ' })
  expect(saved.endpoint).toBe('https://store.test')
  const updated = await updateStorage(deps, SECRET, saved.id, saved.updatedAt, {
    endpoint: '  https://files.test///  ',
    credentials: { accessKeyId: '', sessionToken: '' },
  })
  expect(updated?.endpoint).toBe('https://files.test')
  expect((await resolveStorageConfig(deps, SECRET, saved.id)).config.credentials).toEqual({
    accessKeyId: 'id',
    secretAccessKey: 'secret',
  })
  const drive = await createStorage(deps, SECRET, {
    kind: 'onedrive',
    name: 'video',
    credentials: {
      clientId: 'client',
      refreshToken: 'token',
      clientSecret: 'secret',
      tenantId: 'tenant',
      tokenEndpoint: 'https://token.test',
    },
  })
  await updateStorage(deps, SECRET, drive.id, drive.updatedAt, {
    credentials: { clientId: ' ', clientSecret: '', tenantId: '', tokenEndpoint: '' },
  })
  expect((await resolveStorageConfig(deps, SECRET, drive.id)).config.credentials).toEqual({
    clientId: 'client',
    refreshToken: 'token',
  })
})

it('[spec: cloud-drives/device] isolates simultaneous grants but shares refreshes through a rename', async () => {
  const { deps, store } = createInMemoryDeps()
  const leases = createMemoryLeases()
  const created = await createTest115(deps)
  const { id } = created
  let release!: () => void
  const held = new Promise<void>((done) => {
    release = done
  })
  let started!: () => void
  const refreshing = new Promise<void>((done) => {
    started = done
  })
  const refresh = vi.fn(async (_client: unknown, grant: string) => {
    if (grant === 'old') {
      started()
      await held
    } else await updateStorage(deps, SECRET, id, created.updatedAt, { name: 'Renamed' })
    return { accessToken: grant, refreshToken: `${grant}-next`, expiresAt: Date.now() + 900_000 }
  })
  const bound = {
    ...deps,
    leases,
    storageGateways: {
      '115': { ...deps.storageGateways!.s3!, deviceAuth: { start: vi.fn(), check: vi.fn(), refresh } },
    },
  }
  const session = () => driveSession(bound, SECRET, id, '115', store.get(id)!.credentialsEncrypted)
  const replace = async (refreshToken: string) => {
    const sealed = await encryptConnectorPayload(SECRET, { clientId: 'app', refreshToken })
    store.set(id, { ...store.get(id)!, credentialsEncrypted: sealed })
  }
  await replace('old')
  const old = session()
  const health = checkStorageHealth(bound, SECRET, id)
  await refreshing
  const pending = old.accessToken()
  await replace('new')
  try {
    await expect(Promise.all([session().accessToken(), session().accessToken()])).resolves.toEqual(['new', 'new'])
    expect(leases.rows.size).toBe(2)
    for (const key of leases.rows.keys()) expect(key).toMatch(/^storage-session:[^:]+:[a-f0-9]{64}$/u)
  } finally {
    release()
  }
  await expect(pending).rejects.toBeInstanceOf(StaleWriteError)
  await expect(health).resolves.toEqual({ status: 'unknown', message: null, checkedAt: null })
  expect(store.get(id)?.healthStatus).toBe('unknown')
  await expect(old.accessToken()).rejects.toBeInstanceOf(StaleWriteError)
  expect(store.get(id)?.name).toBe('Renamed')
  await expect(session().accessToken()).resolves.toBe('new')
  expect(refresh).toHaveBeenCalledTimes(2)
  await expect(decryptConnectorPayload(SECRET, store.get(id)!.credentialsEncrypted)).resolves.toMatchObject({
    refreshToken: 'new-next',
  })
})

it('[spec: cloud-drives/device] reuses an application token across drafts and storage operations and renews it on expiry', async () => {
  const { deps, store, probe } = createInMemoryDeps()
  const authorizeApplication = vi.fn(async (id: string, secret: string) => ({
    accessToken: `${id}-${secret}-${Date.now()}`,
    expiresAt: Date.now() + 900_000,
  }))
  const adapter = { ...deps, storageGateways: { '123pan': { ...deps.storageGateways!.s3!, authorizeApplication } } }
  const draft = {
    name: 'Films',
    kind: '123pan' as const,
    credentials: { clientId: 'first', clientSecret: 'app-secret' },
  }
  const clock = vi.spyOn(Date, 'now').mockReturnValue(1900000000000)
  try {
    await expect(createStorage(adapter, SECRET, { ...draft, credentials: {} })).rejects.toBeInstanceOf(
      StorageValidationError,
    )
    await Promise.all([testStorageConnection(adapter, SECRET, draft), testStorageConnection(adapter, SECRET, draft)])
    expect(probe).toHaveBeenCalledWith(
      expect.objectContaining({ credentials: { driveSession: 'first-app-secret-1900000000000' } }),
    )
    const saved = await createStorage(adapter, SECRET, draft)
    const config = async () => (await resolveStorageConfig(adapter, SECRET, saved.id)).config.credentials
    expect(await config()).toEqual({ driveSession: 'first-app-secret-1900000000000' })
    expect(authorizeApplication).toHaveBeenCalledTimes(1)
    const previous = store.get(saved.id)!.credentialsEncrypted
    clock.mockReturnValue(1900000900000)
    vi.spyOn(deps.storagesRepo!, 'saveCredentials').mockResolvedValueOnce(false)
    await expect(config()).rejects.toBeInstanceOf(StaleWriteError)
    expect(await config()).toEqual({ driveSession: 'first-app-secret-1900000900000' })
    expect(store.get(saved.id)!.credentialsEncrypted).not.toBe(previous)
    expect(authorizeApplication).toHaveBeenCalledTimes(2)
    const credentials = { clientId: 'second', clientSecret: 'second-secret' }
    authorizeApplication.mockRejectedValueOnce(new Error('denied'))
    await expect(updateStorage(adapter, SECRET, saved.id, saved.updatedAt, { credentials })).rejects.toThrow('denied')
    await updateStorage(adapter, SECRET, saved.id, saved.updatedAt, { credentials })
    expect(await config()).toEqual({ driveSession: 'second-second-secret-1900000900000' })
  } finally {
    clock.mockRestore()
  }
})

async function createTest115(deps: Deps) {
  const authorization = await encryptConnectorPayload(SECRET, {
    purpose: 'drive-approval',
    client: { kind: '115', clientId: 'app' },
    refreshToken: 'grant',
    accessToken: 'first',
    expiresAt: Date.now() + 300_000,
  })
  return createStorage(deps, SECRET, { kind: '115', name: 'Library', credentials: { authorization } })
}

it('connects CookieCloud primary drives and auto-refreshes once when a health check sees an expired session', async () => {
  resetCookieCloudRefreshCooldownForTest()
  const { deps, probe } = createInMemoryDeps()
  let cookieValue = '__pus=first'
  let allowSession = true
  const cookieCloud: CookieCloudClient = {
    fetchSessions: vi.fn(async (_config, now = Date.now()) => ({
      syncedAt: now,
      drives: allowSession ? { uc: { cookie: cookieValue, updatedAt: now } } : {},
    })),
  }
  const adapter: Deps = {
    ...deps,
    cookieCloud,
    storageGateways: { ...deps.storageGateways, uc: deps.storageGateways!.s3! },
  }
  const draft = { name: 'UC Drive', kind: 'uc' as const, credentials: { cookieCloud: true } }

  await expect(testStorageConnection(adapter, SECRET, draft)).rejects.toBeInstanceOf(StorageValidationError)
  await expect(createStorage(adapter, SECRET, draft)).rejects.toBeInstanceOf(StorageValidationError)

  await syncCookieCloud(adapter, { endpoint: 'https://cc.test', uuid: 'u1', password: 'p1' })

  await testStorageConnection(adapter, SECRET, draft)
  expect(probe).toHaveBeenCalledWith(
    expect.objectContaining({
      credentials: { driveSession: '__pus=first', shareSession: '__pus=first', authMode: 'web' },
    }),
  )

  const created = await createStorage(adapter, SECRET, draft)
  expect(created.cookieCloud).toBe(true)
  await expect(createStorage(adapter, SECRET, { ...draft, name: 'Duplicate UC' })).rejects.toBeInstanceOf(
    ResourceConflictError,
  )
  const resolved = await resolveStorageConfig(adapter, SECRET, created.id)
  expect(resolved.config.credentials).toEqual({
    driveSession: '__pus=first',
    shareSession: '__pus=first',
    authMode: 'web',
  })

  const updated = await updateStorage(adapter, SECRET, created.id, created.updatedAt, {
    credentials: { cookieCloud: true },
  })
  expect(updated?.credentialsConfigured).toBe(true)
  expect(updated?.cookieCloud).toBe(true)

  cookieValue = '__pus=refreshed'
  probe.mockRejectedValueOnce(new Error(DRIVE_REAUTHORIZATION_MESSAGE))
  const health = await checkStorageHealth(adapter, SECRET, created.id)
  expect(health?.status).toBe('online')
  expect(probe).toHaveBeenLastCalledWith(
    expect.objectContaining({
      credentials: { driveSession: '__pus=refreshed', shareSession: '__pus=refreshed', authMode: 'web' },
    }),
  )

  allowSession = false
  resetCookieCloudRefreshCooldownForTest()
  await adapter.siteSettings.set('cookie_cloud_sessions', { syncedAt: Date.now(), drives: {} }, Date.now())
  await expect(
    updateStorage(adapter, SECRET, created.id, updated!.updatedAt, { credentials: { cookieCloud: true } }),
  ).rejects.toBeInstanceOf(StorageValidationError)
  await expect(resolveStorageConfig(adapter, SECRET, created.id)).rejects.toBeInstanceOf(ResourceConflictError)

  await deleteStorage(adapter, created.id)
  allowSession = true
  resetCookieCloudRefreshCooldownForTest()
  const recreated = await createStorage(adapter, SECRET, draft)
  expect(recreated.cookieCloud).toBe(true)
})

it('A22 resolves a stored record into a config with decrypted credentials', async () => {
  const { deps, store } = createInMemoryDeps()
  const created = await createStorage(deps, SECRET, {
    name: 'Config S3',
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'us-east-1',
    prefix: 'media',
    isDefault: true,
    credentials: { accessKeyId: 'AKIA_CONFIG', secretAccessKey: 'SECRET_CONFIG' },
  })
  const record = store.get(created.id) as StorageRecord
  const config = await storageConfigOf(deps, SECRET, record)
  expect(config).toMatchObject({
    kind: 's3',
    endpoint: 'https://s3.example.test',
    bucket: 'media',
    region: 'us-east-1',
    prefix: 'media',
    credentials: { accessKeyId: 'AKIA_CONFIG', secretAccessKey: 'SECRET_CONFIG' },
    options: { forcePathStyle: true },
  })
})
