import { zValidator } from '@hono/zod-validator'
import { requireAdminMiddleware } from '@server/kernel/http'
import type { Hono } from 'hono'
import { z } from 'zod'
import { cancelLanCachePrefetch, getLanCacheStatus, prefetchToLanCache } from '../usecases/lan-cache'
import type { AcquisitionEnv } from './env'

const prefetchSchema = z.union([
  z
    .object({
      fileIds: z.array(z.string().trim().min(1)).min(1).max(200),
      downloaderId: z.string().uuid().optional(),
    })
    .strict(),
  z
    .object({
      mediaType: z.enum(['movie', 'series']),
      tmdbId: z.number().int().positive(),
      seasonNumber: z.number().int().min(0).optional(),
      episodeNumber: z.number().int().min(0).optional(),
      downloaderId: z.string().uuid().optional(),
    })
    .strict(),
])

const cancelSchema = z
  .object({
    downloaderId: z.string().uuid().optional(),
    fileId: z.string().trim().min(1).optional(),
  })
  .strict()

export function registerLanCacheRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/lan-cache/status', requireAdminMiddleware, async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(await getLanCacheStatus(c.get('deps')))
  })

  routes.post('/lan-cache/prefetch', requireAdminMiddleware, zValidator('json', prefetchSchema), async (c) => {
    const result = await prefetchToLanCache(c.get('deps'), c.env, c.req.valid('json'))
    c.header('Cache-Control', 'private, no-store')
    return c.json(result, 202)
  })

  routes.post('/lan-cache/cancel', requireAdminMiddleware, zValidator('json', cancelSchema), async (c) => {
    const result = await cancelLanCachePrefetch(c.get('deps'), c.req.valid('json'))
    c.header('Cache-Control', 'private, no-store')
    return c.json(result)
  })
}
