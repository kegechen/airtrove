import { extractClientNetwork } from '@server/kernel/client-network'
import { storedFilePlayback } from '@server/modules/library'
import { createJellyfinApp } from '@tftt/airfin-core'
import { createDeps, createJellyfinDeps, storageCredentialsSecret } from './composition'
import type { Env } from './env'
import { jellyfinWebNotice } from './jellyfin-web-notice'

export const JELLYFIN_BASE_PATH = '/jellyfin'
const PLAYBACK_INFO_PATH = /^\/jellyfin\/items\/[^/]+\/playbackinfo$/i

export const jellyfinApp = createJellyfinApp({
  basePath: JELLYFIN_BASE_PATH,
  resolveDeps: async (c) => {
    const env = c.env as Env
    const clientNet = await extractClientNetwork(c.req.raw, env.LAN_IP_SECRET)
    return createJellyfinDeps(env, clientNet)
  },
})

export function isJellyfinPath(pathname: string): boolean {
  return pathname.toLowerCase() === JELLYFIN_BASE_PATH || pathname.toLowerCase().startsWith(`${JELLYFIN_BASE_PATH}/`)
}

function findMediaSourceId(url: URL): string | null {
  for (const [name, value] of url.searchParams.entries()) {
    if (name.toLowerCase() === 'mediasourceid' && value) return value
  }
  return null
}

export function prewarmJellyfinPlayback(
  request: Request,
  response: Response,
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'>,
  warm: (fileId: string, env: Env) => Promise<void> = warmLibraryFile,
): void {
  if (request.method !== 'POST' && request.method !== 'GET') return
  if (response.status !== 200 || response.bodyUsed || !response.body) return
  if (!response.headers.get('content-type')?.toLowerCase().includes('application/json')) return
  const url = new URL(request.url)
  if (!PLAYBACK_INFO_PATH.test(url.pathname)) return
  let cloned: Response
  try {
    cloned = response.clone()
  } catch {
    return
  }
  const mediaSourceId = findMediaSourceId(url)
  ctx.waitUntil(
    (async () => {
      const payload = (await cloned.json()) as { MediaSources?: Array<{ Id?: unknown; ETag?: unknown }> }
      const sources = Array.isArray(payload?.MediaSources) ? payload.MediaSources : []
      const selected =
        (mediaSourceId
          ? sources.find((source) => source?.Id === mediaSourceId || source?.ETag === mediaSourceId)
          : null) ?? sources[0]
      const fileId = typeof selected?.ETag === 'string' && selected.ETag ? selected.ETag : null
      if (!fileId) return
      await warm(fileId, env)
    })().catch((error) => {
      console.warn(
        JSON.stringify({
          event: 'jellyfin.prewarm.failed',
          errorClass: error instanceof Error ? error.name : 'UnknownError',
        }),
      )
    }),
  )
}

async function warmLibraryFile(fileId: string, env: Env): Promise<void> {
  const deps = createDeps(env)
  const file = await deps.libraryCatalog.getFile(fileId)
  if (!file) return
  await storedFilePlayback(deps, storageCredentialsSecret(env), file.storageId, file.key)
}

const JELLYFIN_WEB_PATH = `${JELLYFIN_BASE_PATH}/web/`

export function jellyfinWebResponse(request: Request): Response | null {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null
  const url = new URL(request.url)
  const pathname = url.pathname.toLowerCase()
  if (
    pathname === JELLYFIN_BASE_PATH ||
    pathname === `${JELLYFIN_BASE_PATH}/` ||
    pathname === `${JELLYFIN_BASE_PATH}/web`
  ) {
    return Response.redirect(new URL(JELLYFIN_WEB_PATH, url).toString(), 302)
  }
  if (pathname === JELLYFIN_WEB_PATH || pathname === `${JELLYFIN_WEB_PATH}index.html`) {
    return jellyfinWebNotice(request, `${url.origin}${JELLYFIN_BASE_PATH}`)
  }
  return null
}
