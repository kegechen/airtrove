import { zValidator } from '@hono/zod-validator'
import { pageQuery, pageResponse, pageWindow, problem, requireAdminMiddleware } from '@server/kernel/http'
import { API_KEY_SCOPES, type ApiKey } from '@shared/types/identity'
import { Hono } from 'hono'
import { z } from 'zod'
import type { ApiKeyRecord } from '../ports'
import { createApiKey, deleteApiKey, getApiKey, listApiKeys } from '../usecases/api-keys'
import type { IdentityEnv } from './env'
import { requireSessionMiddleware } from './middleware'

const createSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    scope: z.enum(API_KEY_SCOPES).default('full'),
    expiresInDays: z.number().int().min(1).max(3650).nullable().optional(),
  })
  .strict()
const paramsSchema = z.object({ apiKeyId: z.string().uuid() })

export const apiKeyRoutes = new Hono<IdentityEnv>()

apiKeyRoutes.use('/api-keys', requireAdminMiddleware, requireSessionMiddleware)
apiKeyRoutes.use('/api-keys/*', requireAdminMiddleware, requireSessionMiddleware)

apiKeyRoutes.get('/api-keys', zValidator('query', pageQuery({ maxPageSize: 100 })), async (c) => {
  const page = c.req.valid('query')
  const result = await listApiKeys(c.get('deps'), c.get('user').id, pageWindow(page))
  c.header('Cache-Control', 'private, no-store')
  return pageResponse(c, page, result.items.map(representation), result.total)
})

apiKeyRoutes.post('/api-keys', zValidator('json', createSchema), async (c) => {
  const { record, token } = await createApiKey(c.get('deps'), c.get('user').id, c.req.valid('json'))
  c.header('Cache-Control', 'private, no-store')
  c.header('Location', new URL(`/api/api-keys/${record.id}`, c.req.url).toString())
  return c.json({ ...representation(record), token }, 201)
})

apiKeyRoutes.get('/api-keys/:apiKeyId', zValidator('param', paramsSchema), async (c) => {
  const record = await getApiKey(c.get('deps'), c.get('user').id, c.req.valid('param').apiKeyId)
  if (!record) return problem(c, 404, 'not-found', 'API key not found')
  c.header('Cache-Control', 'private, no-store')
  return c.json(representation(record))
})

apiKeyRoutes.delete('/api-keys/:apiKeyId', zValidator('param', paramsSchema), async (c) => {
  const deleted = await deleteApiKey(c.get('deps'), c.get('user').id, c.req.valid('param').apiKeyId)
  if (!deleted) return problem(c, 404, 'not-found', 'API key not found')
  return c.body(null, 204)
})

function representation(record: ApiKeyRecord): ApiKey {
  return {
    id: record.id,
    name: record.name,
    prefix: record.prefix,
    scope: record.scope,
    expiresAt: record.expiresAt === null ? null : new Date(record.expiresAt).toISOString(),
    lastUsedAt: record.lastUsedAt === null ? null : new Date(record.lastUsedAt).toISOString(),
    createdAt: new Date(record.createdAt).toISOString(),
  }
}
