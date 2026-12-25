import { zValidator } from '@hono/zod-validator'
import type { RuntimeSettings } from '@server/env'
import { problem, requireAdminMiddleware, requireMergePatch } from '@server/kernel/http'
import { MAX_PAUSE_LIMIT_MINUTES, MAX_STREMIO_LIVE_STREAM_LIMIT } from '@shared/settings'
import type { InstanceSettings } from '@shared/types/platform'
import type { Context, Hono } from 'hono'
import { z } from 'zod'
import {
  InvalidInstanceSettingError,
  readSettings,
  SiteOriginFromEnvironmentError,
  updateInstanceSettings,
} from '../usecases/runtime'
import type { PlatformEnv } from './env'

const patchSchema = z
  .object({
    siteOrigin: z.string().trim().min(1).max(500).optional(),
    mailFrom: z.string().trim().max(320).nullable().optional(),
    trakt: z
      .object({ clientId: z.string().trim().min(1).max(200), clientSecret: z.string().trim().max(200).optional() })
      .strict()
      .nullable()
      .optional(),
    stremioLiveStreamLimit: z.number().int().min(1).max(MAX_STREMIO_LIVE_STREAM_LIMIT).optional(),
    pauseLimitMinutes: z.number().int().min(1).max(MAX_PAUSE_LIMIT_MINUTES).optional(),
    lanDirectPlayEnabled: z.boolean().optional(),
    lanDirectPlayIpv4: z.boolean().optional(),
  })
  .strict()

export function registerInstanceSettingsRoutes(routes: Hono<PlatformEnv>) {
  routes.get('/instance-settings', requireAdminMiddleware, async (c) => {
    c.header('Cache-Control', 'private, no-store')
    return c.json(view(c, c.env.PUBLIC_APP_ORIGIN, c.env.settings))
  })

  routes.patch('/instance-settings', requireAdminMiddleware, zValidator('json', patchSchema), async (c) => {
    const unsupported = requireMergePatch(c)
    if (unsupported) return unsupported
    const deps = c.get('deps')
    try {
      await updateInstanceSettings(deps, { siteOriginSource: c.env.siteOriginSource }, c.req.valid('json'), Date.now())
    } catch (error) {
      if (error instanceof SiteOriginFromEnvironmentError) {
        return problem(c, 409, 'site-origin-from-environment', 'PUBLIC_APP_ORIGIN sets the site origin', error.message)
      }
      if (error instanceof InvalidInstanceSettingError) {
        return problem(c, 422, 'invalid-instance-setting', `The ${error.field} setting is not valid`, error.message)
      }
      throw error
    }
    const saved = await readSettings(deps)
    const origin = c.env.siteOriginSource === 'environment' ? c.env.PUBLIC_APP_ORIGIN : saved.siteOrigin
    c.header('Cache-Control', 'private, no-store')
    return c.json(view(c, origin, saved.settings))
  })
}

function view(c: Context<PlatformEnv>, origin: string | undefined, settings: RuntimeSettings): InstanceSettings {
  return {
    site: {
      origin: origin ?? null,
      source: origin ? (c.env.siteOriginSource === 'environment' ? 'environment' : 'setting') : null,
    },
    mail: { available: Boolean(c.env.EMAIL), from: settings.mailFrom },
    streaming: { available: Boolean(c.env.STREAM_BUFFER) },
    trakt: { clientId: settings.trakt?.clientId ?? null, configured: Boolean(settings.trakt) },
    stremioLiveStreamLimit: settings.stremioLiveStreamLimit,
    pauseLimitMinutes: settings.pauseLimitMinutes,
    lanDirectPlayEnabled: settings.lanDirectPlayEnabled,
    lanDirectPlayIpv4: settings.lanDirectPlayIpv4,
  }
}
