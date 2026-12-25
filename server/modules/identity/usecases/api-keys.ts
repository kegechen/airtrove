import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import { closeLive, type LiveEventsGateway } from '@server/modules/platform'
import type { ApiKeyScope } from '@shared/types/identity'
import { hashSecret, randomToken } from '../domain/credentials'
import type { ApiKeyRecord, ApiKeysRepo, AuthenticatedUser } from '../ports'

export const API_KEY_TOKEN_PREFIX = 'atk_'
export const API_KEY_DISPLAY_PREFIX_LENGTH = 12
export const API_KEY_LAST_USED_THROTTLE_MS = 5 * 60_000
const DAY_MS = 24 * 60 * 60_000

type Deps = {
  apiKeysRepo: ApiKeysRepo
  liveEvents?: LiveEventsGateway
  defer?: (work: () => Promise<void>) => void
}

export function apiKeySessionId(id: string): string {
  return `api_key:${id}`
}

export function extractApiKeyBearer(header: string | undefined): string | null {
  if (!header) return null
  const match = header.match(/^Bearer\s+(\S+)$/i)
  const token = match?.[1]
  if (!token?.startsWith(API_KEY_TOKEN_PREFIX)) return null
  return token
}

export async function createApiKey(
  deps: Pick<Deps, 'apiKeysRepo'>,
  userId: string,
  input: { name: string; scope: ApiKeyScope; expiresInDays?: number | null },
  now = Date.now(),
): Promise<{ record: ApiKeyRecord; token: string }> {
  const token = `${API_KEY_TOKEN_PREFIX}${randomToken()}`
  const expiresAt =
    input.expiresInDays === undefined || input.expiresInDays === null ? null : now + input.expiresInDays * DAY_MS
  const record: ApiKeyRecord = {
    id: generateUuidV7(now),
    userId,
    name: input.name,
    prefix: token.slice(0, API_KEY_DISPLAY_PREFIX_LENGTH),
    scope: input.scope,
    expiresAt,
    lastUsedAt: null,
    createdAt: now,
    updatedAt: now,
  }
  await deps.apiKeysRepo.create(record, await hashSecret(token))
  return { record, token }
}

export function listApiKeys(
  deps: Pick<Deps, 'apiKeysRepo'>,
  userId: string,
  window: PageWindow,
): Promise<PageOf<ApiKeyRecord>> {
  return deps.apiKeysRepo.listForUser(userId, window)
}

export function getApiKey(deps: Pick<Deps, 'apiKeysRepo'>, userId: string, id: string): Promise<ApiKeyRecord | null> {
  return deps.apiKeysRepo.getForUser(userId, id)
}

export async function deleteApiKey(
  deps: Pick<Deps, 'apiKeysRepo' | 'liveEvents'>,
  userId: string,
  id: string,
  now = Date.now(),
): Promise<boolean> {
  const deleted = await deps.apiKeysRepo.delete(userId, id, now)
  if (deleted) {
    await closeLive(deps.liveEvents, { sessionId: apiKeySessionId(id) }).catch(() => undefined)
  }
  return deleted
}

export async function authenticateApiKey(
  deps: Pick<Deps, 'apiKeysRepo' | 'defer'>,
  token: string,
  now = Date.now(),
): Promise<{ apiKey: ApiKeyRecord; user: AuthenticatedUser } | null> {
  if (!token.startsWith(API_KEY_TOKEN_PREFIX)) return null
  const found = await deps.apiKeysRepo.findBySecret(await hashSecret(token))
  if (!found) return null
  if (found.apiKey.expiresAt !== null && found.apiKey.expiresAt <= now) return null
  if (found.apiKey.lastUsedAt === null || now - found.apiKey.lastUsedAt >= API_KEY_LAST_USED_THROTTLE_MS) {
    const touch = () => deps.apiKeysRepo.touchLastUsed(found.apiKey.id, now).catch(() => undefined)
    if (deps.defer) deps.defer(touch)
    else await touch()
  }
  return found
}
