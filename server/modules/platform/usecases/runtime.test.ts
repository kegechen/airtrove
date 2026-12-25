import type { SiteSettingKey } from '@shared/settings'
import { describe, expect, it } from 'vitest'
import { decryptConnectorPayload } from '../domain/connector-credentials'
import { createMemorySiteSettingsRepo } from '../testing'
import {
  adoptSiteOrigin,
  InvalidInstanceSettingError,
  MissingInstanceSecretError,
  readSettings,
  resolveRuntime,
  SiteOriginFromEnvironmentError,
  updateInstanceSettings,
} from './runtime'
import { createSecretSealer } from './secret-sealer'
import { createSiteSettings } from './site-settings'

function memoryRepo() {
  const siteSettingsRepo = createMemorySiteSettingsRepo()
  let credentialsSecret = ''
  const siteSettings = createSiteSettings(
    siteSettingsRepo,
    createSecretSealer(() => credentialsSecret),
  )
  return {
    deps: { siteSettingsRepo, siteSettings },
    sealWith(secret: string) {
      credentialsSecret = secret
    },
    plain: (key: SiteSettingKey) => siteSettingsRepo.rows.get(key)?.value ?? undefined,
    row: (key: SiteSettingKey) => siteSettingsRepo.rows.get(key),
    has: (key: SiteSettingKey) => siteSettingsRepo.rows.has(key),
    keys: () => [...siteSettingsRepo.rows.keys()],
  }
}

const NOW = 1_700_000_000_000
const CRYPTO_SECRET = 'configured-instance-secret-0123456789abcdef'
const ORDER_A = '00000000-0000-4000-8000-00000000000a'
const ORDER_B = '00000000-0000-4000-8000-00000000000b'

describe('resolveRuntime', () => {
  it('refuses to run without a secret, and keeps none of its own [spec: instance/secret-required]', async () => {
    const store = memoryRepo()
    await expect(resolveRuntime(store.deps, {}, undefined)).rejects.toThrow(MissingInstanceSecretError)
    await expect(resolveRuntime(store.deps, {}, undefined)).rejects.toThrow('CRYPTO_SECRET is not set')
    expect(store.keys()).toEqual([])
  })

  it('derives an independent secret per purpose from the one configured [spec: instance/secret-per-purpose]', async () => {
    const store = memoryRepo()
    const first = await resolveRuntime(store.deps, { instanceSecret: CRYPTO_SECRET }, undefined)
    const secrets = [first.authSecret, first.connectorCredentialsSecret, first.downloadResourceRefSecret]
    expect(new Set(secrets).size).toBe(3)
    for (const secret of secrets) {
      expect(secret).toMatch(/^[0-9a-f]{64}$/)
      expect(secret).not.toBe(CRYPTO_SECRET)
    }
    expect(store.keys()).toEqual([])
    const again = await resolveRuntime(store.deps, { instanceSecret: CRYPTO_SECRET }, undefined)
    expect(again).toEqual(first)
    const elsewhere = await resolveRuntime(memoryRepo().deps, { instanceSecret: CRYPTO_SECRET }, undefined)
    expect(elsewhere.connectorCredentialsSecret).toBe(first.connectorCredentialsSecret)
  })

  it('refuses a CRYPTO_SECRET shorter than 32 characters', async () => {
    await expect(resolveRuntime(memoryRepo().deps, { instanceSecret: 'short' }, undefined)).rejects.toThrow(
      'CRYPTO_SECRET must be at least 32 characters.',
    )
  })

  it('uses defaults until an administrator sets anything', async () => {
    const runtime = await resolveRuntime(memoryRepo().deps, { instanceSecret: CRYPTO_SECRET }, undefined)
    expect(runtime.settings).toEqual({
      mailFrom: null,
      trakt: null,
      stremioLiveStreamLimit: 2,
      downloaderOrder: [],
      storageRouting: {},
      pauseLimitMinutes: 30,
      lanDirectPlayEnabled: true,
      lanDirectPlayIpv4: true,
    })
  })

  it('uses a request origin unsaved until an administrator adopts one, then keeps it [spec: instance/site-origin-from-first-administrator]', async () => {
    const store = memoryRepo()
    const anonymous = await resolveRuntime(store.deps, { instanceSecret: CRYPTO_SECRET }, 'https://stray.example')
    expect(anonymous).toMatchObject({ siteOrigin: 'https://stray.example', siteOriginSource: 'request' })
    expect(store.has('site_origin')).toBe(false)
    expect(await adoptSiteOrigin(store.deps, 'https://first.example', NOW)).toBe('https://first.example')
    expect(await adoptSiteOrigin(store.deps, 'https://late.example', NOW)).toBe('https://first.example')
    expect(await resolveRuntime(store.deps, { instanceSecret: CRYPTO_SECRET }, 'https://second.example')).toMatchObject(
      {
        siteOrigin: 'https://first.example',
        siteOriginSource: 'setting',
      },
    )
    expect((await resolveRuntime(store.deps, { instanceSecret: CRYPTO_SECRET }, undefined)).siteOrigin).toBe(
      'https://first.example',
    )
    const fixed = await resolveRuntime(
      store.deps,
      { instanceSecret: CRYPTO_SECRET, siteOrigin: 'https://env.example' },
      'https://x.example',
    )
    expect(fixed).toMatchObject({ siteOrigin: 'https://env.example', siteOriginSource: 'environment' })
  })

  it('leaves the origin unknown without a request, and never saves an unusable request origin', async () => {
    const store = memoryRepo()
    const configured = { instanceSecret: CRYPTO_SECRET }
    expect((await resolveRuntime(store.deps, configured, undefined)).siteOrigin).toBeUndefined()
    expect((await resolveRuntime(store.deps, configured, 'http://plain.example')).siteOrigin).toBeUndefined()
    expect(store.has('site_origin')).toBe(false)
    expect((await resolveRuntime(store.deps, configured, 'http://localhost:7171')).siteOrigin).toBe(
      'http://localhost:7171',
    )
  })
})

describe('updateInstanceSettings', () => {
  async function context(store: ReturnType<typeof memoryRepo>) {
    const runtime = await resolveRuntime(store.deps, { instanceSecret: CRYPTO_SECRET }, undefined)
    store.sealWith(runtime.connectorCredentialsSecret)
    return {
      connectorCredentialsSecret: runtime.connectorCredentialsSecret,
      siteOriginSource: runtime.siteOriginSource,
    }
  }

  it('saves every Admin › Instance setting and keeps the Trakt secret sealed [spec: instance/settings-kept]', async () => {
    const store = memoryRepo()
    const ctx = await context(store)
    await updateInstanceSettings(
      store.deps,
      ctx,
      {
        siteOrigin: ' https://media.example/ ',
        mailFrom: 'no-reply@media.example',
        trakt: { clientId: 'client', clientSecret: 'trakt-secret' },
        stremioLiveStreamLimit: 4,
        pauseLimitMinutes: 90,
        lanDirectPlayEnabled: false,
        lanDirectPlayIpv4: false,
      },
      NOW,
    )
    await store.deps.siteSettings.set('downloader_order', [ORDER_B, ORDER_A], NOW)
    const trakt = store.row('trakt_app')
    expect(trakt?.value).toBeNull()
    const sealed = trakt?.valueEncrypted as string
    expect(sealed).not.toContain('trakt-secret')
    expect(await decryptConnectorPayload(ctx.connectorCredentialsSecret, sealed)).toEqual({
      clientId: 'client',
      clientSecret: 'trakt-secret',
    })
    expect(await readSettings(store.deps)).toEqual({
      siteOrigin: 'https://media.example',
      settings: {
        mailFrom: 'no-reply@media.example',
        trakt: { clientId: 'client', clientSecret: 'trakt-secret' },
        stremioLiveStreamLimit: 4,
        downloaderOrder: [ORDER_B, ORDER_A],
        storageRouting: {},
        pauseLimitMinutes: 90,
        lanDirectPlayEnabled: false,
        lanDirectPlayIpv4: false,
      },
    })

    for (const change of [{ pauseLimitMinutes: 0 }, { pauseLimitMinutes: 1441 }]) {
      await expect(updateInstanceSettings(store.deps, ctx, change, NOW)).rejects.toBeInstanceOf(
        InvalidInstanceSettingError,
      )
    }
    await expect(
      store.deps.siteSettings.set('downloader_order', { a: 1 } as unknown as string[], NOW),
    ).rejects.toThrow()
    expect((await readSettings(store.deps)).settings.downloaderOrder).toEqual([ORDER_B, ORDER_A])

    await updateInstanceSettings(store.deps, ctx, { trakt: { clientId: 'client-2' } }, NOW)
    expect((await readSettings(store.deps)).settings.trakt).toEqual({
      clientId: 'client-2',
      clientSecret: 'trakt-secret',
    })
    await updateInstanceSettings(store.deps, ctx, { trakt: null, mailFrom: null }, NOW)
    const cleared = await readSettings(store.deps)
    expect(cleared.settings).toMatchObject({ trakt: null, mailFrom: null })
  })

  it('treats a Trakt secret sealed under another instance secret as unconfigured', async () => {
    const store = memoryRepo()
    const ctx = await context(store)
    await updateInstanceSettings(store.deps, ctx, { trakt: { clientId: 'client', clientSecret: 'trakt-secret' } }, NOW)
    const other = await resolveRuntime(
      store.deps,
      { instanceSecret: 'another-instance-secret-0123456789abcdef' },
      undefined,
    )
    expect(other.settings.trakt).toBeNull()
  })

  it('refuses invalid values without saving any part of the change', async () => {
    const store = memoryRepo()
    const ctx = await context(store)
    for (const change of [
      { siteOrigin: 'http://media.example' },
      { siteOrigin: 'https://media.example/app' },
      { mailFrom: 'Airtrove' },
      { trakt: { clientId: 'client' } },
      { stremioLiveStreamLimit: 0 },
      { pauseLimitMinutes: 90, stremioLiveStreamLimit: 21 },
    ]) {
      await expect(updateInstanceSettings(store.deps, ctx, change, NOW)).rejects.toBeInstanceOf(
        InvalidInstanceSettingError,
      )
    }
    expect(store.has('pause_limit_minutes')).toBe(false)
  })

  it('refuses to change a site origin PUBLIC_APP_ORIGIN sets', async () => {
    const store = memoryRepo()
    await expect(
      updateInstanceSettings(
        store.deps,
        { siteOriginSource: 'environment' },
        { siteOrigin: 'https://media.example' },
        NOW,
      ),
    ).rejects.toBeInstanceOf(SiteOriginFromEnvironmentError)
  })
})
