import { env } from 'cloudflare:test'
import type { RawEnv } from '@server/env'
import worker from '@server/worker'
import { describe, expect, it } from 'vitest'
import { sessionCookie, sessionInsert } from './sessions'

const executionContext = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext

function rawEnv(overrides: Partial<RawEnv>): RawEnv {
  const {
    PUBLIC_APP_ORIGIN: _origin,
    authSecret: _auth,
    connectorCredentialsSecret: _connector,
    downloadResourceRefSecret: _ref,
    settings: _settings,
    ...bindings
  } = env
  return { ...bindings, ...overrides } as RawEnv
}

async function adminCookie(authSecret: string): Promise<string> {
  const userId = crypto.randomUUID()
  const token = crypto.randomUUID()
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, name, email, role, disabled, created_at, updated_at)
       VALUES (?, 'Admin', ?, 'admin', 0, ?, ?)`,
    ).bind(userId, `${userId}@app.test`, Date.now(), Date.now()),
    sessionInsert(env.DB, userId, token),
  ])
  return sessionCookie(token, authSecret)
}

function call(testEnv: RawEnv, origin: string, path: string, cookie: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cookie', cookie)
  if (init.body && !headers.has('content-type')) headers.set('content-type', 'application/merge-patch+json')
  return worker.fetch(new Request(`${origin}${path}`, { ...init, headers }), testEnv, executionContext)
}

async function derivedAuthSecret(testEnv: RawEnv, origin: string): Promise<string> {
  await worker.fetch(new Request(`${origin}/api/health`), testEnv, executionContext)
  const { resolveRuntimeEnv } = await import('@server/composition')
  return (await resolveRuntimeEnv(testEnv)).authSecret
}

describe('Admin › Instance', () => {
  it('takes the first administrator’s origin until an administrator changes it [spec: instance/site-origin-changed]', async () => {
    const testEnv = rawEnv({})
    const cookie = await adminCookie(await derivedAuthSecret(testEnv, 'https://stray.app.test'))
    const background = await import('@server/composition').then((m) => m.resolveRuntimeEnv(testEnv))
    expect(background.PUBLIC_APP_ORIGIN).toBeUndefined()

    const first = await call(testEnv, 'https://first.app.test', '/api/instance-settings', cookie)
    expect(await first.json()).toMatchObject({ site: { origin: 'https://first.app.test', source: 'setting' } })
    const read = await call(testEnv, 'https://other.app.test', '/api/instance-settings', cookie)
    expect(read.status).toBe(200)
    expect(await read.json()).toMatchObject({ site: { origin: 'https://first.app.test', source: 'setting' } })

    const invalid = await call(testEnv, 'https://first.app.test', '/api/instance-settings', cookie, {
      method: 'PATCH',
      body: JSON.stringify({ siteOrigin: 'http://media.app.test/app' }),
    })
    expect(invalid.status).toBe(422)

    const saved = await call(testEnv, 'https://first.app.test', '/api/instance-settings', cookie, {
      method: 'PATCH',
      body: JSON.stringify({ siteOrigin: 'https://media.app.test/' }),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({ site: { origin: 'https://media.app.test', source: 'setting' } })

    const contract = await worker.fetch(
      new Request('https://first.app.test/api/openapi.json'),
      testEnv,
      executionContext,
    )
    expect(await contract.json()).toMatchObject({ servers: [{ url: 'https://media.app.test/api' }] })
  })

  it('shows PUBLIC_APP_ORIGIN and refuses to change it [spec: instance/site-origin-fixed-by-deployment]', async () => {
    const testEnv = rawEnv({ PUBLIC_APP_ORIGIN: 'https://app.test' })
    const cookie = await adminCookie(await derivedAuthSecret(testEnv, 'https://app.test'))

    const read = await call(testEnv, 'https://app.test', '/api/instance-settings', cookie)
    expect(await read.json()).toMatchObject({ site: { origin: 'https://app.test', source: 'environment' } })

    const change = await call(testEnv, 'https://app.test', '/api/instance-settings', cookie, {
      method: 'PATCH',
      body: JSON.stringify({ siteOrigin: 'https://media.app.test' }),
    })
    expect(change.status).toBe(409)
  })

  it('applies the mail sender, Trakt app and Stremio limit to the next request [spec: instance/settings-apply-at-once]', async () => {
    const testEnv = rawEnv({ PUBLIC_APP_ORIGIN: 'https://app.test' })
    const cookie = await adminCookie(await derivedAuthSecret(testEnv, 'https://app.test'))

    const saved = await call(testEnv, 'https://app.test', '/api/instance-settings', cookie, {
      method: 'PATCH',
      body: JSON.stringify({
        mailFrom: 'no-reply@app.test',
        trakt: { clientId: 'trakt-client', clientSecret: 'trakt-secret' },
        stremioLiveStreamLimit: 3,
      }),
    })
    expect(saved.status).toBe(200)
    const body = await saved.json()
    expect(body).toMatchObject({
      mail: { available: true, from: 'no-reply@app.test' },
      trakt: { clientId: 'trakt-client', configured: true },
      stremioLiveStreamLimit: 3,
    })
    expect(JSON.stringify(body)).not.toContain('trakt-secret')
    const stored = await env.DB.prepare(
      `SELECT value, value_encrypted FROM site_settings WHERE key = 'trakt_app'`,
    ).first<{ value: string | null; value_encrypted: string | null }>()
    expect(stored?.value).toBeNull()
    expect(stored?.value_encrypted).toMatch(/^v1\./u)
    expect(stored?.value_encrypted).not.toContain('trakt-secret')

    const plain = await call(testEnv, 'https://app.test', '/api/instance-settings', cookie, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ stremioLiveStreamLimit: 2 }),
    })
    expect(plain.status).toBe(415)
  })

  it('lets an administrator order the downloaders and set the pause limit', async () => {
    const testEnv = rawEnv({ PUBLIC_APP_ORIGIN: 'https://app.test' })
    const cookie = await adminCookie(await derivedAuthSecret(testEnv, 'https://app.test'))
    const api = (path: string, init: RequestInit = {}) => call(testEnv, 'https://app.test', path, cookie, init)
    const create = async (description: string) => {
      const response = await api('/api/downloaders', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ description, kind: 'agent', credentials: {}, options: {}, enabled: true }),
      })
      expect(response.status).toBe(201)
      return ((await response.json()) as { id: string }).id
    }
    const read = async () => (await (await api('/api/instance-settings')).json()) as { pauseLimitMinutes: number }
    const order = async () =>
      ((await (await api('/api/downloader-order')).json()) as { items: { id: string }[] }).items.map(({ id }) => id)
    const setOrder = (ids: string[]) =>
      api('/api/downloader-order', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ order: ids }),
      })
    const own = await create('Own node')
    expect((await read()).pauseLimitMinutes).toBe(30)
    expect(await order()).toContain(own)

    const savedOrder = await setOrder([own])
    expect(savedOrder.status).toBe(200)
    expect((await order())[0]).toBe(own)
    const saved = await api('/api/instance-settings', {
      method: 'PATCH',
      body: JSON.stringify({ pauseLimitMinutes: 60, lanDirectPlayEnabled: false, lanDirectPlayIpv4: false }),
    })
    expect(saved.status).toBe(200)
    expect(await saved.json()).toMatchObject({
      pauseLimitMinutes: 60,
      lanDirectPlayEnabled: false,
      lanDirectPlayIpv4: false,
    })
    expect(await (await api('/api/instance-settings')).json()).toMatchObject({
      pauseLimitMinutes: 60,
      lanDirectPlayEnabled: false,
      lanDirectPlayIpv4: false,
    })

    expect((await setOrder([own, own])).status).toBe(422)
    const tooLong = await api('/api/instance-settings', {
      method: 'PATCH',
      body: JSON.stringify({ pauseLimitMinutes: 0 }),
    })
    expect(tooLong.status).toBe(422)
  })

  it('refuses to serve without CRYPTO_SECRET, instead of making one of its own', async () => {
    const testEnv = rawEnv({ PUBLIC_APP_ORIGIN: 'https://app.test', CRYPTO_SECRET: '' })
    await expect(worker.fetch(new Request('https://app.test/api/health'), testEnv, executionContext)).rejects.toThrow(
      'CRYPTO_SECRET is not set',
    )
    const rows = await env.DB.prepare('SELECT key FROM site_settings').all()
    expect(rows.results).toEqual([])
  })
})
