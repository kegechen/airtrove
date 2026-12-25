import { describe, expect, it, vi } from 'vitest'
import { hashSecret } from '../domain/credentials'
import type { ApiKeyRecord, ApiKeysRepo, AuthenticatedUser } from '../ports'
import {
  API_KEY_DISPLAY_PREFIX_LENGTH,
  API_KEY_LAST_USED_THROTTLE_MS,
  API_KEY_TOKEN_PREFIX,
  apiKeySessionId,
  authenticateApiKey,
  createApiKey,
  deleteApiKey,
  extractApiKeyBearer,
  getApiKey,
  listApiKeys,
} from './api-keys'

const adminUser: AuthenticatedUser = {
  id: 'admin-1',
  name: 'Admin',
  email: 'admin@example.test',
  image: null,
  role: 'admin',
  mustChangePassword: false,
}

function memoryRepo(owner: AuthenticatedUser = adminUser) {
  const rows = new Map<string, { record: ApiKeyRecord; secretHash: string; deletedAt: number | null }>()
  const touchLastUsed = vi.fn(async (id: string, now: number) => {
    const entry = rows.get(id)
    if (entry && entry.deletedAt === null) {
      entry.record = { ...entry.record, lastUsedAt: now, updatedAt: now }
    }
  })
  const repo: ApiKeysRepo = {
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
        if (entry.deletedAt === null && entry.secretHash === secretHash && owner.role === 'admin') {
          return { apiKey: entry.record, user: owner }
        }
      }
      return null
    },
    touchLastUsed,
  }
  return { repo, rows, touchLastUsed }
}

describe('personal API keys', () => {
  it('generates prefixed tokens, stores only SHA-256 hashes, and enforces expiry and revocation', async () => {
    const { repo, rows } = memoryRepo()
    const now = 1_700_000_000_000
    const { record, token } = await createApiKey(
      { apiKeysRepo: repo },
      adminUser.id,
      { name: 'Local Agent', scope: 'full', expiresInDays: 7 },
      now,
    )

    expect(token.startsWith(API_KEY_TOKEN_PREFIX)).toBe(true)
    expect(token.length).toBeGreaterThan(40)
    expect(record.prefix).toBe(token.slice(0, API_KEY_DISPLAY_PREFIX_LENGTH))
    expect(record.expiresAt).toBe(now + 7 * 24 * 60 * 60_000)

    const stored = rows.get(record.id)
    expect(stored?.secretHash).toBe(await hashSecret(token))
    expect(stored?.secretHash).not.toBe(token)

    expect(await getApiKey({ apiKeysRepo: repo }, adminUser.id, record.id)).toEqual(record)
    expect(await listApiKeys({ apiKeysRepo: repo }, adminUser.id, { limit: 10, offset: 0 })).toEqual({
      items: [record],
      total: 1,
    })

    const authed = await authenticateApiKey({ apiKeysRepo: repo }, token, now + 1000)
    expect(authed?.user.id).toBe(adminUser.id)
    expect(authed?.apiKey.scope).toBe('full')

    expect(await authenticateApiKey({ apiKeysRepo: repo }, token, record.expiresAt!)).toBeNull()
    expect(await authenticateApiKey({ apiKeysRepo: repo }, `${API_KEY_TOKEN_PREFIX}wrong`, now + 1000)).toBeNull()

    const close = vi.fn(async () => ({ closed: 0 }))
    const liveEvents = { publish: vi.fn(async () => ({ listeners: 0 })), close }
    expect(await deleteApiKey({ apiKeysRepo: repo, liveEvents }, adminUser.id, record.id, now + 2000)).toBe(true)
    expect(close).toHaveBeenCalledWith({ sessionId: apiKeySessionId(record.id) })
    expect(await deleteApiKey({ apiKeysRepo: repo, liveEvents }, adminUser.id, record.id, now + 2000)).toBe(false)
    expect(await authenticateApiKey({ apiKeysRepo: repo }, token, now + 3000)).toBeNull()
  })

  it('throttles lastUsedAt writes and dispatches via defer when provided', async () => {
    const { repo, touchLastUsed } = memoryRepo()
    const now = 1_700_000_000_000
    const { token } = await createApiKey(
      { apiKeysRepo: repo },
      adminUser.id,
      { name: 'Read Agent', scope: 'read' },
      now,
    )

    const deferred: Array<Promise<void>> = []
    const defer = vi.fn((work: () => Promise<void>) => {
      deferred.push(work())
    })

    await authenticateApiKey({ apiKeysRepo: repo, defer }, token, now + 1000)
    await Promise.all(deferred)
    expect(defer).toHaveBeenCalledTimes(1)
    expect(touchLastUsed).toHaveBeenCalledTimes(1)

    await authenticateApiKey({ apiKeysRepo: repo, defer }, token, now + 2000)
    expect(touchLastUsed).toHaveBeenCalledTimes(1)

    await authenticateApiKey({ apiKeysRepo: repo, defer }, token, now + 1000 + API_KEY_LAST_USED_THROTTLE_MS)
    await Promise.all(deferred)
    expect(touchLastUsed).toHaveBeenCalledTimes(2)
  })

  it('extracts only Bearer tokens starting with atk_', () => {
    expect(extractApiKeyBearer('Bearer atk_abc123')).toBe('atk_abc123')
    expect(extractApiKeyBearer('bearer atk_abc123')).toBe('atk_abc123')
    expect(extractApiKeyBearer('Bearer not_an_api_key')).toBeNull()
    expect(extractApiKeyBearer('DPoP atk_abc123')).toBeNull()
    expect(extractApiKeyBearer(undefined)).toBeNull()
  })
})
