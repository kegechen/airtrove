import type { Env } from '@server/env'
import { type ClientNetwork, validateLanStreamUrl } from '@server/kernel/client-network'
import type { LanPlaybackResolver, LanPlaybackTargetInput } from '@server/modules/library'
import type { Deps } from './deps'

const LAN_RESOLVE_HUB_TIMEOUT_MS = 1_000

export function createLanPlaybackResolver(
  deps: Pick<Deps, 'downloadersRepo'>,
  env: Pick<Env, 'DOWNLOADER_HUB' | 'settings'>,
  clientNet: ClientNetwork | null | undefined,
): LanPlaybackResolver | undefined {
  if (!env.settings.lanDirectPlayEnabled) return undefined
  if (clientNet?.country !== 'CN') return undefined
  const hubNamespace = env.DOWNLOADER_HUB
  if (!hubNamespace) return undefined

  return {
    async resolve(input: LanPlaybackTargetInput): Promise<string | null> {
      const enabled = await deps.downloadersRepo.listEnabled()
      const agents = enabled.filter((record) => record.kind === 'agent' && record.healthStatus === 'online')
      if (agents.length === 0) return null

      const allowIpv4 = env.settings.lanDirectPlayIpv4
      const body = JSON.stringify({
        clientNet,
        allowIpv4,
        ...input,
      })

      const attempts = agents.map(async (agent): Promise<string | null> => {
        try {
          const stub = hubNamespace.get(hubNamespace.idFromName(agent.id))
          const response = await stub.fetch('https://downloader-hub.internal/lan/resolve', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body,
            signal: AbortSignal.timeout(LAN_RESOLVE_HUB_TIMEOUT_MS),
          })
          if (!response.ok) return null
          const payload = (await response.json()) as { url?: unknown }
          return validateLanStreamUrl(payload?.url)
        } catch {
          return null
        }
      })

      return firstValidUrl(attempts)
    },
  }
}

function firstValidUrl(attempts: Promise<string | null>[]): Promise<string | null> {
  if (attempts.length === 0) return Promise.resolve(null)
  return new Promise((resolve) => {
    let remaining = attempts.length
    let settled = false
    for (const attempt of attempts) {
      attempt.then(
        (url) => {
          if (settled) return
          if (url) {
            settled = true
            resolve(url)
            return
          }
          remaining -= 1
          if (remaining === 0) resolve(null)
        },
        () => {
          if (settled) return
          remaining -= 1
          if (remaining === 0) resolve(null)
        },
      )
    }
  })
}
