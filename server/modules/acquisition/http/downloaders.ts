import { zValidator } from '@hono/zod-validator'
import { StaleWriteError } from '@server/kernel/errors'
import {
  boundedCollection,
  idParamsSchema,
  isAdministrator,
  problem,
  requireAdminMiddleware,
  requireMergePatch,
} from '@server/kernel/http'
import { ArchivedFileError, PlaybackRefusedError } from '@server/modules/storage'
import { ADMIN_DOWNLOADER_KINDS } from '@shared/types/acquisition'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import { InvalidNodeProofError } from '../ports'
import { getDownloaderOrder, InvalidDownloaderOrderError, setDownloaderOrder } from '../usecases/download-routing'
import {
  authenticateNodeSession,
  checkDownloaderHealth,
  createDownloader,
  DownloaderDisabledError,
  deleteDownloader,
  getDownloader,
  getDownloaderChoice,
  getDownloaderJoinCode,
  getDownloaderNode,
  InvalidJoinCodeError,
  issueDownloaderJoinCode,
  joinDownloader,
  listDownloaderChoices,
  listDownloaders,
  updateDownloader,
} from '../usecases/downloaders'
import {
  LanPrefetchGrantError,
  LanPrefetchRateLimitError,
  resolveLanPrefetchLink,
} from '../usecases/lan-cache'
import type { AcquisitionEnv } from './env'

const downloaderIdParamsSchema = z.object({ downloaderId: z.string().uuid() })
const downloaderOrderSchema = z.object({ order: z.array(z.string().uuid()).max(100) }).strict()

const downloaderSchema = z.object({
  description: z.string().trim().optional(),
  kind: z.enum(ADMIN_DOWNLOADER_KINDS),
  options: z.record(z.string(), z.string()).default({}),
  enabled: z.boolean(),
})

const downloaderPatchSchema = z
  .object({
    description: z.string().trim().nullable().optional(),
    kind: z.enum(ADMIN_DOWNLOADER_KINDS).optional(),
    options: z.record(z.string(), z.string().nullable()).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0)

const downloaderListQuerySchema = z.object({ include: z.literal('totals').optional() })

const nodePublicKeySchema = z.object({
  kty: z.literal('OKP'),
  crv: z.literal('Ed25519'),
  x: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
})

const joiningNodeSchema = z.object({
  nodePublicKey: nodePublicKeySchema,
  nodeName: z.string().trim().max(200).optional(),
  agentVersion: z.string().trim().max(100).optional(),
  agentCommit: z.string().trim().max(100).optional(),
  platform: z.string().trim().max(100).optional(),
})

const downloaderJoinSchema = joiningNodeSchema.extend({ joinCode: z.string().min(1) }).strict()
const lanCacheLinkSchema = z.object({ fileId: z.string().trim().min(1), grant: z.string().trim().min(1) }).strict()

const DPOP_CHALLENGE = 'DPoP algs="EdDSA"'

export function registerPublicDownloaderSessionRoutes(routes: Hono<AcquisitionEnv>) {
  routes.post('/downloaders/joins', async (c) => {
    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return problem(c, 400, 'malformed-request', 'The request body is not valid JSON')
    }
    const input = downloaderJoinSchema.safeParse(body)
    if (!input.success) return problem(c, 422, 'validation-error', 'Request validation failed')
    try {
      const joined = await joinDownloader(c.get('deps'), input.data, nodeProofRequest(c))
      c.header('Location', joined.links.node)
      c.header('Cache-Control', 'private, no-store')
      return c.json(joined, 201)
    } catch (error) {
      if (error instanceof InvalidNodeProofError) return invalidNodeProof(c)
      if (error instanceof InvalidJoinCodeError) {
        c.header('WWW-Authenticate', DPOP_CHALLENGE)
        return problem(c, 401, 'invalid-join-code', 'The join code is invalid', error.message)
      }
      if (error instanceof StaleWriteError) {
        return problem(c, 409, 'downloader-changed', 'The downloader changed while the node joined')
      }
      if (error instanceof DownloaderDisabledError) {
        return problem(c, 403, 'downloader-disabled', 'The downloader is disabled', error.message)
      }
      throw error
    }
  })

  routes.get('/downloaders/:downloaderId/session', async (c) => {
    const params = downloaderIdParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid downloaderId')

    const session = await nodeSession(c, params.data.downloaderId)
    if (session instanceof Response) return session

    if (c.req.header('Upgrade')?.toLowerCase() !== 'websocket') {
      return problem(c, 426, 'upgrade-required', 'WebSocket upgrade is required')
    }

    if (!c.env.DOWNLOADER_HUB) {
      return problem(c, 503, 'resource-unavailable', 'DownloaderHub Durable Object is not configured')
    }

    const stub = c.env.DOWNLOADER_HUB.get(c.env.DOWNLOADER_HUB.idFromName(session.downloaderId))
    const headers = new Headers(c.req.raw.headers)
    headers.set('X-Downloader-Id', session.downloaderId)
    headers.delete('X-Node-Key')
    headers.delete('X-Node-Id')
    headers.set('X-Node-Key', session.keyThumbprint)
    headers.set('X-Node-Id', session.nodeId)
    if (!headers.has('CF-IPCountry')) {
      const cfCountry = (c.req.raw as Request & { cf?: { country?: unknown } }).cf?.country
      if (typeof cfCountry === 'string' && cfCountry.trim()) headers.set('CF-IPCountry', cfCountry.trim())
    }
    return stub.fetch(new Request('https://downloader-hub.internal/session', { method: 'GET', headers }))
  })

  routes.post('/downloaders/:downloaderId/lan-cache/link', async (c) => {
    const params = downloaderIdParamsSchema.safeParse(c.req.param())
    if (!params.success) return problem(c, 422, 'validation-error', 'Invalid downloaderId')

    const session = await nodeSession(c, params.data.downloaderId)
    if (session instanceof Response) return session

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return problem(c, 400, 'malformed-request', 'The request body is not valid JSON')
    }
    const parsed = lanCacheLinkSchema.safeParse(body)
    if (!parsed.success) return problem(c, 422, 'validation-error', 'Request validation failed')

    try {
      const target = await resolveLanPrefetchLink(c.get('deps'), c.env, {
        downloaderId: session.downloaderId,
        fileId: parsed.data.fileId,
        grant: parsed.data.grant,
      })
      c.header('Cache-Control', 'private, no-store')
      return c.json(target)
    } catch (error) {
      if (error instanceof LanPrefetchGrantError) {
        return problem(c, 403, 'invalid-lan-prefetch-grant', 'Invalid LAN prefetch grant', error.message)
      }
      if (error instanceof LanPrefetchRateLimitError) {
        return problem(c, 429, 'rate-limit-exceeded', 'Too many requests', error.message)
      }
      if (error instanceof ArchivedFileError) {
        const status = error.reason === 'file-not-found' ? 404 : 409
        return problem(c, status, error.reason, 'Raw download link is unavailable', error.message)
      }
      if (error instanceof PlaybackRefusedError) {
        return problem(c, 409, 'playback-refused', 'Original file download was refused by storage', error.message)
      }
      throw error
    }
  })
}

async function nodeSession(c: Context<AcquisitionEnv>, downloaderId: string) {
  try {
    const session = await authenticateNodeSession(c.get('deps'), downloaderId, nodeProofRequest(c))
    return session ?? invalidNodeProof(c)
  } catch (error) {
    if (error instanceof InvalidNodeProofError) return invalidNodeProof(c)
    throw error
  }
}

function nodeProofRequest(c: Context<AcquisitionEnv>) {
  return { method: c.req.method, url: c.req.url, proof: c.req.header('DPoP') }
}

function invalidNodeProof(c: Context<AcquisitionEnv>) {
  c.header('WWW-Authenticate', `${DPOP_CHALLENGE}, error="invalid_dpop_proof"`)
  return problem(c, 401, 'invalid-node-proof', 'The node proof is invalid')
}

export function registerDownloaderRoutes(routes: Hono<AcquisitionEnv>) {
  routes.get('/downloader-order', requireAdminMiddleware, async (c) => {
    c.header('Cache-Control', 'private, no-store')
    const { items, ...order } = await getDownloaderOrder(c.get('deps'))
    return c.json(boundedCollection(items, order))
  })

  routes.put('/downloader-order', requireAdminMiddleware, zValidator('json', downloaderOrderSchema), async (c) => {
    try {
      const saved = await setDownloaderOrder(c.get('deps'), c.req.valid('json').order)
      c.header('Cache-Control', 'private, no-store')
      const { items, ...order } = saved
      return c.json(boundedCollection(items, order))
    } catch (error) {
      if (error instanceof InvalidDownloaderOrderError) {
        return problem(c, 422, 'invalid-downloader-order', 'The downloader order is not valid', error.message)
      }
      throw error
    }
  })

  routes.get('/downloaders', zValidator('query', downloaderListQuerySchema), async (c) => {
    const deps = c.get('deps')
    const totals = c.req.valid('query').include === 'totals'
    const items = isAdministrator(c) ? await listDownloaders(deps, { totals }) : await listDownloaderChoices(deps)
    return c.json(boundedCollection(items))
  })

  routes.get('/downloaders/:id', zValidator('param', idParamsSchema), async (c) => {
    const { id } = c.req.valid('param')
    const deps = c.get('deps')
    const item = isAdministrator(c) ? await getDownloader(deps, id) : await getDownloaderChoice(deps, id)
    if (!item) return c.json({ error: 'Downloader not found.' }, 404)
    return c.json(item)
  })

  routes.post('/downloaders', requireAdminMiddleware, zValidator('json', downloaderSchema), async (c) => {
    const data = c.req.valid('json')
    const item = await createDownloader(c.get('deps'), data)
    c.header('Location', new URL(`/api/downloaders/${item.id}`, c.req.url).toString())
    return c.json(item, 201)
  })

  routes.patch(
    '/downloaders/:id',
    requireAdminMiddleware,
    zValidator('param', idParamsSchema),
    zValidator('json', downloaderPatchSchema),
    async (c) => {
      const unsupported = requireMergePatch(c)
      if (unsupported) return unsupported
      const { id } = c.req.valid('param')
      const item = await updateDownloader(c.get('deps'), id, c.req.valid('json'))
      if (!item) return c.json({ error: 'Downloader not found.' }, 404)
      return c.json(item)
    },
  )

  routes.delete('/downloaders/:id', requireAdminMiddleware, zValidator('param', idParamsSchema), async (c) => {
    const { id } = c.req.valid('param')
    const deleted = await deleteDownloader(c.get('deps'), id)
    if (!deleted) return c.json({ error: 'Downloader not found.' }, 404)
    return c.body(null, 204)
  })

  routes.get('/downloaders/:id/health', requireAdminMiddleware, zValidator('param', idParamsSchema), async (c) => {
    const health = await checkDownloaderHealth(c.get('deps'), c.req.valid('param').id)
    if (!health) return c.json({ error: 'Connection not found.' }, 404)
    c.header('Cache-Control', 'private, no-store')
    return c.json(health)
  })

  routes.post(
    '/downloaders/:downloaderId/join-codes',
    requireAdminMiddleware,
    zValidator('param', downloaderIdParamsSchema),
    async (c) => {
      const { downloaderId } = c.req.valid('param')
      const created = await issueDownloaderJoinCode(c.get('deps'), downloaderId, new URL(c.req.url).origin)
      c.header('Cache-Control', 'private, no-store')
      c.header('Location', new URL(`/api/downloaders/${downloaderId}/join-codes/${created.id}`, c.req.url).toString())
      return c.json(created, 201)
    },
  )

  routes.get(
    '/downloaders/:downloaderId/join-codes/:codeId',
    requireAdminMiddleware,
    zValidator('param', downloaderIdParamsSchema.extend({ codeId: z.string().min(1) })),
    async (c) => {
      const { downloaderId, codeId } = c.req.valid('param')
      const code = await getDownloaderJoinCode(c.get('deps'), downloaderId, codeId)
      if (!code) return problem(c, 404, 'not-found', 'Join code not found')
      c.header('Cache-Control', 'private, no-store')
      return c.json(code)
    },
  )

  routes.get(
    '/downloaders/:downloaderId/nodes/:keyThumbprint',
    requireAdminMiddleware,
    zValidator('param', downloaderIdParamsSchema.extend({ keyThumbprint: z.string().min(1).max(128) })),
    async (c) => {
      const { downloaderId, keyThumbprint } = c.req.valid('param')
      const node = await getDownloaderNode(c.get('deps'), downloaderId, keyThumbprint)
      if (!node) return problem(c, 404, 'not-found', 'Node not found')
      c.header('Cache-Control', 'private, no-store')
      return c.json(node)
    },
  )
}
