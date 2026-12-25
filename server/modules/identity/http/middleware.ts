import { problem } from '@server/kernel/http'
import { adoptSiteOrigin } from '@server/modules/platform'
import type { Context, MiddlewareHandler } from 'hono'
import { apiKeySessionId, authenticateApiKey, extractApiKeyBearer } from '../usecases/api-keys'
import type { IdentityEnv } from './env'

export const requireAuthMiddleware: MiddlewareHandler<IdentityEnv> = async (c, next) => {
  const deps = c.get('deps')
  const session = await deps.accounts.getSession(c.req.raw.headers)
  if (session) {
    if (session.user.mustChangePassword) {
      return problem(c, 403, 'password-change-required', 'Choose your own password before using Airtrove')
    }
    c.set('principal', { userId: session.user.id, role: session.user.role })
    c.set('sessionId', session.id)
    c.set('user', session.user)
    c.set('authMethod', 'session')
    if (session.user.role === 'admin') await adoptRequestOrigin(c)
    await next()
    return
  }

  const bearer = extractApiKeyBearer(c.req.header('Authorization'))
  if (bearer && deps.apiKeysRepo) {
    const auth = await authenticateApiKey({ apiKeysRepo: deps.apiKeysRepo, defer: deps.defer }, bearer, Date.now())
    if (auth) {
      if (auth.user.mustChangePassword) {
        return problem(c, 403, 'password-change-required', 'Choose your own password before using Airtrove')
      }
      if (auth.apiKey.scope === 'read' && c.req.method !== 'GET' && c.req.method !== 'HEAD') {
        return problem(c, 403, 'insufficient-scope', 'This API key only allows read-only requests')
      }
      c.set('principal', { userId: auth.user.id, role: auth.user.role })
      c.set('sessionId', apiKeySessionId(auth.apiKey.id))
      c.set('user', auth.user)
      c.set('authMethod', 'api_key')
      if (auth.user.role === 'admin') await adoptRequestOrigin(c)
      await next()
      return
    }
  }

  return problem(c, 401, 'authentication-required', 'Authentication required')
}

export const requireSessionMiddleware: MiddlewareHandler<IdentityEnv> = async (c, next) => {
  if (c.get('authMethod') !== 'session') {
    return problem(c, 403, 'session-required', 'Browser session required')
  }
  await next()
}

async function adoptRequestOrigin(c: Context<IdentityEnv>) {
  if (c.env.siteOriginSource !== 'request' || !c.env.PUBLIC_APP_ORIGIN) return
  c.env.PUBLIC_APP_ORIGIN = await adoptSiteOrigin(c.get('deps'), c.env.PUBLIC_APP_ORIGIN, Date.now())
  c.env.siteOriginSource = 'setting'
}
