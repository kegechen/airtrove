import type { Env } from '@server/env'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import { hashSecret } from '../domain/credentials'
import type { Accounts, ApiKeyRecord, ApiKeysRepo, AuthenticatedUser } from '../ports'
import { apiKeyRoutes } from './api-keys'
import type { IdentityEnv, IdentityRouteDeps } from './env'
import { requireAuthMiddleware } from './middleware'

const env = {
  PUBLIC_APP_ORIGIN: 'https://app.test',
  authSecret: 'unit-test-better-auth-secret-0123456789abcdef',
} as unknown as Env

const adminA: AuthenticatedUser = {
  id: 'admin-a',
  name: 'Admin A',
  email: 'a@app.test',
  image: null,
  role: 'admin',
  mustChangePassword: false,
}

const adminB: AuthenticatedUser = {
  id: 'admin-b',
  name: 'Admin B',
  email: 'b@app.test',
  image: null,
  role: 'admin',
  mustChangePassword: false,
}

const member: AuthenticatedUser = {
  id: 'user-1',
  name: 'Member',
  email: 'm@app.test',
  image: null,
  role: 'user',
  mustChangePassword: false,
}

function createHarness() {
  const rows = new Map<string, { record: ApiKeyRecord; secretHash: string; deletedAt: number | null }>()
  let activeSessionUser: AuthenticatedUser | null = adminA

  const accounts = {
    async getSession() {
      return activeSessionUser && { id: 'session-1', expiresAt: '2027-01-01T00:00:00.000Z', user: activeSessionUser }
    },
  } as unknown as Accounts

  const apiKeysRepo: ApiKeysRepo = {
    async create(record, secretHash) {
      rows.set(record.id, { record, secretHash, deletedAt: null })
    },
    async listForUser(userId, window) {
      const live = [...rows.values()]
        .filter((entry) => entry.record.userId === userId && entry.deletedAt === null)
        .map((entry) => entry.record)
      return { items: live.slice(window.offset, window.offset + window.limit), total: live.length }
    },
    async getForUser(userId, id) {
      const entry = rows.get(id)
      return entry && entry.deletedAt === null && entry.record.userId === userId ? entry.record : null
    },
    async delete(userId, id, now) {
      const entry = rows.get(id)
      if (!entry || entry.deletedAt !== null || entry.record.userId !== userId) return false
      entry.deletedAt = now
      return true
    },
    async findBySecret(secretHash) {
      for (const entry of rows.values()) {
        if (entry.deletedAt === null && entry.secretHash === secretHash) {
          const owner = entry.record.userId === adminA.id ? adminA : adminB
          return { apiKey: entry.record, user: owner }
        }
      }
      return null
    },
    async touchLastUsed() {},
  }

  const app = new Hono<IdentityEnv>()
  app.use('*', async (c, next) => {
    c.set('deps', { accounts, apiKeysRepo } as unknown as IdentityRouteDeps)
    await next()
  })
  app.use('/api/*', requireAuthMiddleware)
  app.route('/api', apiKeyRoutes)

  return {
    setSessionUser: (next: AuthenticatedUser | null) => {
      activeSessionUser = next
    },
    call: (path: string, init?: RequestInit) => app.fetch(new Request(`https://app.test${path}`, init), env),
    rows,
  }
}

describe('API keys HTTP routes', () => {
  it('supports create, list, get, revoke lifecycle and enforces admin + browser-session + ownership isolation', async () => {
    const { setSessionUser, call, rows } = createHarness()

    const createdRes = await call('/api/api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Local Agent', scope: 'read', expiresInDays: 30 }),
    })
    expect(createdRes.status).toBe(201)
    expect(createdRes.headers.get('cache-control')).toContain('no-store')
    const created = (await createdRes.json()) as { id: string; token: string; prefix: string; scope: string }
    expect(created.token.startsWith('atk_')).toBe(true)
    expect(created.scope).toBe('read')
    expect(rows.get(created.id)?.secretHash).toBe(await hashSecret(created.token))

    const listRes = await call('/api/api-keys')
    expect(listRes.status).toBe(200)
    expect(listRes.headers.get('cache-control')).toContain('no-store')
    const listed = (await listRes.json()) as { items: Array<Record<string, unknown>> }
    expect(listed.items).toHaveLength(1)
    expect(listed.items[0]).not.toHaveProperty('token')

    const getRes = await call(`/api/api-keys/${created.id}`)
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('cache-control')).toContain('no-store')

    setSessionUser(adminB)
    expect((await call(`/api/api-keys/${created.id}`)).status).toBe(404)
    expect((await call(`/api/api-keys/${created.id}`, { method: 'DELETE' })).status).toBe(404)

    setSessionUser(member)
    expect((await call('/api/api-keys')).status).toBe(403)
    expect(
      (
        await call('/api/api-keys', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ name: 'Nope' }),
        })
      ).status,
    ).toBe(403)

    setSessionUser(null)
    const viaKey = await call('/api/api-keys', { headers: { authorization: `Bearer ${created.token}` } })
    expect(viaKey.status).toBe(403)
    expect(await viaKey.json()).toMatchObject({ type: expect.stringContaining('session-required') })

    setSessionUser(adminA)
    expect((await call(`/api/api-keys/${created.id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await call(`/api/api-keys/${created.id}`)).status).toBe(404)
  })

  it('rejects invalid create payloads', async () => {
    const { call } = createHarness()
    const badScope = await call('/api/api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', scope: 'superadmin' }),
    })
    expect(badScope.status).toBe(400)

    const badExpiry = await call('/api/api-keys', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bad', expiresInDays: 0 }),
    })
    expect(badExpiry.status).toBe(400)
  })
})
