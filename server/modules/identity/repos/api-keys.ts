import type { createDb } from '@server/db/client'
import { apiKeys, user } from '@server/db/schema'
import { and, asc, count, desc, eq, isNull } from 'drizzle-orm'
import type { ApiKeysRepo, AuthenticatedUser } from '../ports'

type Db = ReturnType<typeof createDb>

const apiKeyColumns = {
  id: apiKeys.id,
  userId: apiKeys.userId,
  name: apiKeys.name,
  prefix: apiKeys.prefix,
  scope: apiKeys.scope,
  expiresAt: apiKeys.expiresAt,
  lastUsedAt: apiKeys.lastUsedAt,
  createdAt: apiKeys.createdAt,
  updatedAt: apiKeys.updatedAt,
}

const userColumns = {
  id: user.id,
  name: user.name,
  email: user.email,
  image: user.image,
  role: user.role,
  mustChangePassword: user.mustChangePassword,
}

export function createApiKeysRepo(db: Db): ApiKeysRepo {
  return {
    async create(record, secretHash) {
      await db.insert(apiKeys).values({ ...record, secretHash })
    },

    async listForUser(userId, window) {
      const owned = and(eq(apiKeys.userId, userId), isNull(apiKeys.deletedAt))
      const [items, [counted]] = await Promise.all([
        db
          .select(apiKeyColumns)
          .from(apiKeys)
          .where(owned)
          .orderBy(desc(apiKeys.createdAt), asc(apiKeys.id))
          .limit(window.limit)
          .offset(window.offset),
        db.select({ value: count() }).from(apiKeys).where(owned),
      ])
      return { items, total: counted?.value ?? 0 }
    },

    async getForUser(userId, id) {
      const [row] = await db
        .select(apiKeyColumns)
        .from(apiKeys)
        .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId), isNull(apiKeys.deletedAt)))
        .limit(1)
      return row ?? null
    },

    async delete(userId, id, now) {
      const rows = await db
        .update(apiKeys)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(apiKeys.id, id), eq(apiKeys.userId, userId), isNull(apiKeys.deletedAt)))
        .returning({ id: apiKeys.id })
      return rows.length === 1
    },

    async findBySecret(secretHash) {
      const [row] = await db
        .select({ apiKey: apiKeyColumns, user: userColumns })
        .from(apiKeys)
        .innerJoin(user, eq(user.id, apiKeys.userId))
        .where(
          and(
            eq(apiKeys.secretHash, secretHash),
            isNull(apiKeys.deletedAt),
            eq(user.disabled, false),
            isNull(user.removedAt),
            eq(user.role, 'admin'),
          ),
        )
        .limit(1)
      return row ? { apiKey: row.apiKey, user: toAuthenticatedUser(row.user) } : null
    },

    async touchLastUsed(id, now) {
      await db
        .update(apiKeys)
        .set({ lastUsedAt: now, updatedAt: now })
        .where(and(eq(apiKeys.id, id), isNull(apiKeys.deletedAt)))
    },
  }
}

function toAuthenticatedUser(row: {
  id: string
  name: string
  email: string | null
  image: string | null
  role: string | null
  mustChangePassword: boolean
}): AuthenticatedUser {
  return {
    id: row.id,
    name: row.name,
    email: row.email || null,
    image: row.image,
    role: row.role === 'admin' ? 'admin' : 'user',
    mustChangePassword: row.mustChangePassword,
  }
}
