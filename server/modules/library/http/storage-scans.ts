import { zValidator } from '@hono/zod-validator'
import {
  boundedCollection,
  pageQuery,
  pageRepresentation,
  pageResponse,
  problem,
  requireAdminMiddleware,
  setPageLinks,
} from '@server/kernel/http'
import { credentialsSecret, displayPath } from '@server/modules/storage'
import type { StorageScan, StorageScanFile, StorageScanFileMatch } from '@shared/types/library'
import { Hono } from 'hono'
import { z } from 'zod'
import type { StorageScanFileRecord } from '../ports'
import {
  listUnidentifiedFiles,
  type MatchedScanFileRecord,
  matchScanFile,
  scanFileCandidates,
  skipScanFile,
} from '../usecases/scan-matches'
import {
  cancelStorageScan,
  createStorageScan,
  getStorageScan,
  listStorageScans,
  type StorageScanRecord,
} from '../usecases/storage-scans'
import { storageUsage } from '../usecases/storage-usage'
import type { StorageScanEnv } from './env'

const createSchema = z
  .object({
    storageId: z.string().trim().min(1).max(200),
    mode: z.enum(['incremental', 'full']).optional(),
  })
  .strict()
const listQuerySchema = z
  .object({
    page: z.coerce.number().int().positive().default(1),
    pageSize: z.coerce.number().int().min(1).max(50).default(20),
  })
  .strict()
const paramsSchema = z.object({ scanId: z.string().uuid() })
const fileParamsSchema = z.object({ fileId: z.string().uuid() })
const fileListQuerySchema = pageQuery({ pageSize: 50, maxPageSize: 100 })
  .extend({ storageId: z.string().trim().min(1).max(200).optional() })
  .strict()
const tmdbId = z.number().int().positive()
const mediaKey = z.string().trim().min(1).max(300)
const matchSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('album'), mediaKey }).strict(),
  z.object({ kind: z.literal('book'), mediaKey }).strict(),
  z.object({ kind: z.literal('movie'), tmdbId }).strict(),
  z
    .object({
      kind: z.literal('tv'),
      tmdbId,
      seasonNumber: z.number().int().min(0),
      episodeNumber: z.number().int().positive(),
      matchFolder: z.boolean().optional(),
    })
    .strict(),
])

export const storageScanRoutes = new Hono<StorageScanEnv>()
registerStorageScanRoutes(storageScanRoutes)
registerStorageScanFileRoutes(storageScanRoutes)

function registerStorageScanRoutes(routes: Hono<StorageScanEnv>) {
  routes.post('/storage-scans', requireAdminMiddleware, zValidator('json', createSchema), async (c) => {
    const scan = await createStorageScan(c.get('deps'), { ...c.req.valid('json'), requestedByUserId: c.get('user').id })
    c.header('Location', new URL(`/api/storage-scans/${scan.id}`, c.req.url).toString())
    return c.json(representation(scan), 201)
  })

  routes.get('/storage-scans', requireAdminMiddleware, zValidator('query', listQuerySchema), async (c) => {
    const query = c.req.valid('query')
    const result = await listStorageScans(c.get('deps'), query)
    setPageLinks(c, query, result.total)
    return c.json(pageRepresentation(result.items.map(representation), query.page, query.pageSize, result.total))
  })

  routes.delete('/storage-scans/:scanId', requireAdminMiddleware, zValidator('param', paramsSchema), async (c) => {
    const result = await cancelStorageScan(c.get('deps'), c.req.valid('param').scanId)
    if (result === 'missing') return problem(c, 404, 'not-found', 'Storage scan not found')
    if (result === 'closed') return problem(c, 409, 'scan-closed', 'Storage scan is already finishing or finished')
    return c.body(null, 204)
  })

  routes.get('/storage-scans/:scanId', requireAdminMiddleware, zValidator('param', paramsSchema), async (c) => {
    const scan = await getStorageScan(c.get('deps'), c.req.valid('param').scanId)
    if (!scan) return problem(c, 404, 'not-found', 'Storage scan not found')
    return c.json(representation(scan))
  })
}

function registerStorageScanFileRoutes(routes: Hono<StorageScanEnv>) {
  routes.get('/storage-scan-files', requireAdminMiddleware, zValidator('query', fileListQuerySchema), async (c) => {
    const { storageId, ...page } = c.req.valid('query')
    const result = await listUnidentifiedFiles(c.get('deps'), { storageId, page })
    return pageResponse(c, page, result.items.map(fileRepresentation), result.total, {
      countsByStorage: result.countsByStorage,
    })
  })

  routes.get(
    '/storage-scan-files/:fileId/candidates',
    requireAdminMiddleware,
    zValidator('param', fileParamsSchema),
    async (c) => c.json(boundedCollection(await scanFileCandidates(c.get('deps'), c.req.valid('param').fileId))),
  )

  routes.put(
    '/storage-scan-files/:fileId/match',
    requireAdminMiddleware,
    zValidator('param', fileParamsSchema),
    zValidator('json', matchSchema),
    async (c) => {
      const input = c.req.valid('json')
      const matchFolder = input.kind === 'tv' ? input.matchFolder === true : false
      const match: StorageScanFileMatch =
        input.kind === 'tv'
          ? {
              kind: 'tv',
              tmdbId: input.tmdbId,
              seasonNumber: input.seasonNumber,
              episodeNumber: input.episodeNumber,
            }
          : input
      const file = await matchScanFile(c.get('deps'), c.req.valid('param').fileId, match, undefined, { matchFolder })
      return c.json(fileRepresentation(file))
    },
  )

  routes.put(
    '/storage-scan-files/:fileId/skip',
    requireAdminMiddleware,
    zValidator('param', fileParamsSchema),
    async (c) => c.json(fileRepresentation(await skipScanFile(c.get('deps'), c.req.valid('param').fileId))),
  )

  routes.get('/storage-usage', requireAdminMiddleware, async (c) =>
    c.json(await storageUsage(c.get('deps'), credentialsSecret(c))),
  )
}

function fileRepresentation(record: StorageScanFileRecord | MatchedScanFileRecord): StorageScanFile {
  if (record.reason !== 'no_match' || record.error !== null) throw new Error('Unexpected file in manual matching.')
  const matchedCount = 'matchedCount' in record ? record.matchedCount : undefined
  return {
    id: record.id,
    scanId: record.scanId,
    storageId: record.storageId,
    path: displayPath(record.path),
    name: record.name,
    sizeBytes: record.sizeBytes,
    collectionType: record.collectionType,
    status: record.status,
    reason: record.reason,
    error: record.error,
    guess: record.guess,
    guessed: record.guessed,
    media: record.media,
    match: record.match,
    ...(matchedCount && matchedCount > 1 ? { matchedCount } : {}),
    scannedAt: new Date(record.updatedAt).toISOString(),
  }
}

function representation(record: StorageScanRecord): StorageScan {
  return {
    ...record,
    createdAt: new Date(record.createdAt).toISOString(),
    finishedAt: record.finishedAt === null ? null : new Date(record.finishedAt).toISOString(),
  }
}
