import type { Env } from '@server/env'
import { requireAdminMiddleware } from '@server/kernel/http'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { hashSecret } from '../domain/credentials'
import type { Accounts, ApiKeyRecord, ApiKeysRepo, AuthenticatedUser } from '../ports'
import type { IdentityEnv, IdentityRouteDeps } from './env'
import { requireAuthMiddleware, requireSessionMiddleware } from './middleware'

const env = {
  PUBLIC_APP_ORIGIN: 'https://app.test',
  authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
} as unknown as Env

const user: AuthenticatedUser = {
  id: 'user-1',
  name: 'User',
  email: null,
  image: null,
  role: 'user',
  mustChangePassword: false,
}

const adminUser: AuthenticatedUser = {
  id: 'admin-1',
  name: 'Admin',
  email: 'admin@app.test',
  image: null,
  role: 'admin',
  mustChangePassword: false,
}

describe('session and API key authentication middleware', () => {
  function authDeps(
    session: { user: AuthenticatedUser } | null,
    keys: Array<{ token: string; record: ApiKeyRecord; owner: AuthenticatedUser }> = [],
  ): IdentityRouteDeps {
    const accounts = {
      async getSession() {
        return session && { id: 'session-1', expiresAt: '2027-01-01T00:00:00.000Z', user: session.user }
      },
    } as unknown as Accounts
    const apiKeysRepo = {
      async findBySecret(secretHash: string) {
        for (const item of keys) {
          if ((await hashSecret(item.token)) === secretHash && item.owner.role === 'admin') {
            return { apiKey: item.record, user: item.owner }
          }
        }
        return null
      },
      async touchLastUsed() {},
    } as unknown as ApiKeysRepo
    return { accounts, apiKeysRepo } as unknown as IdentityRouteDeps
  }

  function makeApp(deps: IdentityRouteDeps) {
    const app = new Hono<IdentityEnv>()
    app.use('*', async (c, next) => {
      c.set('deps', deps)
      await next()
    })
    app.use('*', requireAuthMiddleware)
    app.get('/api/catalog/items', (c) => c.json({ ...c.get('principal'), authMethod: c.get('authMethod') }))
    app.post('/api/storage-scans', requireAdminMiddleware, (c) => c.json({ ok: true }))
    app.get('/api/api-keys', requireAdminMiddleware, requireSessionMiddleware, (c) => c.json({ ok: true }))
    return (path: string, init?: RequestInit) => app.fetch(new Request(`https://app.test${path}`, init), env)
  }

  function apiKeyRecord(overrides: Partial<ApiKeyRecord> = {}): ApiKeyRecord {
    return {
      id: 'key-1',
      userId: adminUser.id,
      name: 'Agent',
      prefix: 'atk_validkey',
      scope: 'full',
      expiresAt: null,
      lastUsedAt: null,
      createdAt: 1,
      updatedAt: 1,
      ...overrides,
    }
  }

  it('refuses a request without a session or API key, and offers no token challenge', async () => {
    const response = await makeApp(authDeps(null))('/api/catalog/items')
    expect(response.status).toBe(401)
    expect(response.headers.has('www-authenticate')).toBe(false)
  })

  it('refuses an outside access token in place of a session [spec: auth/agent-tokens-refused]', async () => {
    const response = await makeApp(authDeps(null))('/api/catalog/items', {
      headers: { authorization: 'DPoP token', dpop: 'proof' },
    })
    expect(response.status).toBe(401)
    expect(await response.json()).toMatchObject({ type: expect.stringContaining('authentication-required') })
    expect(response.headers.has('www-authenticate')).toBe(false)
  })

  it('refuses a member who has not yet replaced the initial password', async () => {
    const response = await makeApp(authDeps({ user: { ...user, mustChangePassword: true } }))('/api/catalog/items')
    expect(response.status).toBe(403)
    expect(await response.json()).toMatchObject({ type: expect.stringContaining('password-change-required') })
  })

  it('lets a signed-in member through as the principal with session authMethod', async () => {
    const response = await makeApp(authDeps({ user }))('/api/catalog/items')
    expect(await response.json()).toEqual({ userId: 'user-1', role: 'user', authMethod: 'session' })
  })

  it('authenticates an administrator API key with full scope and blocks API key management routes', async () => {
    const token = 'atk_validkey_full_secret_token_123456'
    const call = makeApp(authDeps(null, [{ token, record: apiKeyRecord({ scope: 'full' }), owner: adminUser }]))

    const read = await call('/api/catalog/items', { headers: { authorization: `Bearer ${token}` } })
    expect(read.status).toBe(200)
    expect(await read.json()).toEqual({ userId: 'admin-1', role: 'admin', authMethod: 'api_key' })

    const write = await call('/api/storage-scans', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(write.status).toBe(200)

    const manage = await call('/api/api-keys', { headers: { authorization: `Bearer ${token}` } })
    expect(manage.status).toBe(403)
    expect(await manage.json()).toMatchObject({ type: expect.stringContaining('session-required') })
  })

  it('enforces read-only scope for read API keys', async () => {
    const token = 'atk_validkey_read_secret_token_123456'
    const call = makeApp(authDeps(null, [{ token, record: apiKeyRecord({ scope: 'read' }), owner: adminUser }]))

    const read = await call('/api/catalog/items', { headers: { authorization: `Bearer ${token}` } })
    expect(read.status).toBe(200)

    const write = await call('/api/storage-scans', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    })
    expect(write.status).toBe(403)
    expect(await write.json()).toMatchObject({ type: expect.stringContaining('insufficient-scope') })
  })

  it('allows browser session admins onto session-only API key management routes and prefers session over invalid bearer', async () => {
    const call = makeApp(authDeps({ user: adminUser }))
    const response = await call('/api/api-keys', { headers: { authorization: 'Bearer atk_invalid' } })
    expect(response.status).toBe(200)
  })
})
