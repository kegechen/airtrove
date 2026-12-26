import { readResourceConfig } from '@server/config'
import {
  DEFAULT_METADATA_RETRY_AFTER_SECONDS,
  MetadataBusyError,
  MetadataIncompleteError,
  ResourceConflictError,
  ResourceNotFoundError,
  ResourceUnavailableError,
  ResourceUpstreamError,
  StaleWriteError,
} from '@server/kernel/errors'
import { problem, type RouteEnv, requireAdminMiddleware } from '@server/kernel/http'
import { PRO_REQUIRED_PROBLEM } from '@shared/editions'
import { Hono, type MiddlewareHandler } from 'hono'
import { type AppDeps, createDeps } from './composition'
import {
  conditionalRequestMiddleware,
  logRequestFailure,
  normalizeProblemMiddleware,
  requestBoundaryMiddleware,
} from './kernel/protocol'
import {
  downloaderRoutes,
  downloadRoutes,
  downloadStreamRoutes,
  downloadUploadRoutes,
  indexerRoutes,
  lanCacheRoutes,
  ManagedDownloaderError,
  publicDownloaderSessionRoutes,
  publicLocalDownloadRoutes,
  streamPieceRoutes,
  torrentRoutes,
} from './modules/acquisition'
import {
  type AuthenticatedUser,
  accountRoutes,
  apiKeyRoutes,
  appPasswordRoutes,
  authRoutes,
  invitationRoutes,
  memberRemovalRoutes,
  requireAuthMiddleware,
  requireSessionMiddleware,
} from './modules/identity'
import {
  bookLibraryRoutes,
  libraryRoutes,
  mediaFileRoutes,
  memberMetadataRoutes,
  metadataSettingRoutes,
  musicLibraryRoutes,
  playbackRoutes,
  publicPlayRoutes,
  SubtitleCredentialsRejectedError,
  storageScanRoutes,
  subtitleRoutes,
} from './modules/library'
import { metadataRoutes, noteMetadataBusy } from './modules/metadata'
import { notificationRoutes } from './modules/notifications'
import {
  backgroundTaskRoutes,
  hashCacheRoutes,
  instanceSettingsRoutes,
  licenseRoutes,
  liveRoutes,
  ProRequiredError,
  versionRoutes,
} from './modules/platform'
import { fulfilmentRuleRoutes, requestDownloadRoutes, requestRoutes } from './modules/requests'
import {
  bookPlaceRoutes,
  collectionRoutes,
  favoriteSongRoutes,
  markRoutes,
  playlistRoutes,
  playStateRoutes,
  publicPlaylistCoverRoutes,
} from './modules/shelf'
import { AliyunDriveAuthorizationError, storageRoutes, ZpanAuthorizationError } from './modules/storage'
import { connectorRoutes, importListRoutes, subscriptionRoutes } from './modules/subscriptions'
import {
  availabilityRoutes,
  bookCoverRoutes,
  bookPageRoutes,
  calendarRoutes,
  catalogRoutes,
  chartRoutes,
  downloadListRoutes,
  editionRoutes,
  memberRoutes,
  musicPageRoutes,
  nodeTaskRoutes,
  onboardingRoutes,
  playlistPageRoutes,
  searchRoutes,
  signInBackdropRoutes,
  stremioAddonRoutes,
  stremioCorsMiddleware,
  stremioSettingsRoutes,
} from './modules/views'
import { publicContractRoutes } from './openapi/routes'

type AppEnv = RouteEnv<AppDeps, { user: AuthenticatedUser }>

const app = new Hono<AppEnv>()

app.use('*', requestBoundaryMiddleware)
app.use('*', normalizeProblemMiddleware)
function executionContextIfProvided<T extends { executionCtx: unknown }>(c: T): T['executionCtx'] | undefined {
  try {
    return c.executionCtx
  } catch {
    return undefined
  }
}

const withDependencies: MiddlewareHandler<AppEnv> = async (c, next) => {
  const execution = executionContextIfProvided(c)
  c.set('deps', createDeps(c.env, c.get('trace'), execution && ((work) => execution.waitUntil(work()))))
  await next()
}
app.use('/auth/*', withDependencies)
app.route('/', signInBackdropRoutes)
app.route('/', authRoutes)

const routes = new Hono<AppEnv>()
routes.use(
  '*',
  conditionalRequestMiddleware((c, request) => {
    const execution = executionContextIfProvided(c)
    return Promise.resolve(app.fetch(request, c.env, execution as ExecutionContext | undefined))
  }),
)
routes.get('/', (c) =>
  c.json({ resource: c.req.url, openapi: `${readResourceConfig(c.env).resourceUrl}/openapi.json` }),
)
routes.get('/health', (c) => c.json({ ok: true, name: 'airtrove' }))
routes.route('/', publicContractRoutes)
routes.use('*', withDependencies)
routes.route('/', publicLocalDownloadRoutes)
routes.route('/', publicDownloaderSessionRoutes)
routes.route('/', downloadUploadRoutes)
routes.route('/', streamPieceRoutes)
routes.route('/', publicPlayRoutes)
routes.route('/', publicPlaylistCoverRoutes)
routes.use('*', requireAuthMiddleware)
routes.use('/indexers/*', requireAdminMiddleware)
routes.use('/indexers', requireAdminMiddleware)
routes.use('/indexer-activity', requireAdminMiddleware)
routes.use('/torrents', requireAdminMiddleware)
routes.use('/torrents/*', requireAdminMiddleware)
routes.on('POST', '/downloads', requireAdminMiddleware)
routes.use('/fulfilment-rules', requireAdminMiddleware)
routes.use('/fulfilment-rules/*', requireAdminMiddleware)
routes.use('/request-policies/*', requireAdminMiddleware)
routes.use('/members', requireAdminMiddleware)
routes.use('/members/*', requireAdminMiddleware)
routes.use('/invitations', requireAdminMiddleware)
routes.use('/invitations/*', requireAdminMiddleware)
routes.use('/media-sources', requireAdminMiddleware)
routes.use('/media-sources/*', requireAdminMiddleware)
routes.use('/metadata-addons', requireAdminMiddleware)
routes.use('/metadata-addons/*', requireAdminMiddleware)
routes.use('/metadata-samples/*', requireAdminMiddleware)
routes.use('/metadata-preferences', requireAdminMiddleware)
routes.use('/metadata-refreshes', requireAdminMiddleware)
routes.use('/subtitle-preferences', requireAdminMiddleware)
routes.use('/subtitle-sources', requireAdminMiddleware)
routes.use('/subtitle-sources/*', requireAdminMiddleware)
routes.use('/subtitle-coverage', requireAdminMiddleware)
routes.use('/missing-subtitles', requireAdminMiddleware)
routes.use('/subtitle-searches', requireAdminMiddleware)
routes.use('/notification-channels', requireAdminMiddleware)
routes.use('/notification-channels/*', requireAdminMiddleware)
routes.use('/notification-routes', requireAdminMiddleware)
routes.use('/notification-routes/*', requireAdminMiddleware)
routes.use('/indexer-addon-manifest', requireAdminMiddleware)
routes.use('/api-keys', requireAdminMiddleware, requireSessionMiddleware)
routes.use('/api-keys/*', requireAdminMiddleware, requireSessionMiddleware)
routes.use('/app-passwords', requireSessionMiddleware)
routes.use('/app-passwords/*', requireSessionMiddleware)
routes.use('/stremio-addon', requireSessionMiddleware)
routes.use('/stremio-addon/*', requireSessionMiddleware)
routes.use('/account/notification-channel/webhook-secret', requireSessionMiddleware)
routes.route('/catalog', catalogRoutes)
routes.route('/', searchRoutes)
routes.route('/', chartRoutes)
routes.route('/', musicLibraryRoutes)
routes.route('/', favoriteSongRoutes)
routes.route('/', musicPageRoutes)
routes.route('/', bookLibraryRoutes)
routes.route('/', bookPlaceRoutes)
routes.route('/', bookPageRoutes)
routes.route('/', subscriptionRoutes)
routes.route('/', bookCoverRoutes)
routes.route('/', connectorRoutes)
routes.route('/', importListRoutes)
routes.route('/', indexerRoutes)

routes.route('/', torrentRoutes)
routes.route('/', libraryRoutes)
routes.route('/', markRoutes)
routes.route('/', calendarRoutes)
routes.route('/', collectionRoutes)
routes.route('/', playlistRoutes)
routes.route('/', playlistPageRoutes)
routes.route('/', metadataRoutes)
routes.route('/', metadataSettingRoutes)
routes.route('/', memberMetadataRoutes)
routes.route('/', subtitleRoutes)
routes.route('/', notificationRoutes)
routes.route('/', downloaderRoutes)
routes.route('/', lanCacheRoutes)
routes.route('/', licenseRoutes)
routes.route('/', hashCacheRoutes)
routes.route('/', editionRoutes)
routes.route('/', onboardingRoutes)
routes.route('/', instanceSettingsRoutes)
routes.route('/', versionRoutes)
routes.route('/', storageRoutes)
routes.route('/', requestDownloadRoutes)
routes.route('/', downloadRoutes)
routes.route('/', nodeTaskRoutes)
routes.route('/', downloadListRoutes)
routes.route('/', downloadStreamRoutes)
routes.route('/', requestRoutes)
routes.route('/', fulfilmentRuleRoutes)
routes.route('/', memberRoutes)
routes.route('/', memberRemovalRoutes)
routes.route('/', invitationRoutes)
routes.route('/', mediaFileRoutes)
routes.route('/', availabilityRoutes)
routes.route('/', playbackRoutes)
routes.route('/', playStateRoutes)
routes.route('/', accountRoutes)
routes.route('/', apiKeyRoutes)
routes.route('/', appPasswordRoutes)
routes.route('/', backgroundTaskRoutes)
routes.route('/', storageScanRoutes)
routes.route('/', stremioSettingsRoutes)
routes.route('/', liveRoutes)

app.route('/api', routes)

const stremio = new Hono<AppEnv>()
stremio.use('*', stremioCorsMiddleware)
stremio.use('*', withDependencies)
stremio.route('/', stremioAddonRoutes)
app.route('/stremio', stremio)
app.notFound((c) => problem(c, 404, 'not-found', 'Resource not found'))
app.onError(async (error, c) => {
  if (error instanceof MetadataBusyError) {
    await noteMetadataBusy(c.get('deps'), error, Date.now()).catch((cause: unknown) =>
      console.warn(`AirMeta busy signal could not be recorded: ${String(cause)}`),
    )
  }
  if (error instanceof MetadataBusyError || error instanceof MetadataIncompleteError) {
    const retryAfter =
      error instanceof MetadataBusyError ? error.retryAfterSeconds : DEFAULT_METADATA_RETRY_AFTER_SECONDS
    const response = problem(
      c,
      503,
      'metadata-busy',
      'The metadata service is busy',
      'Metadata is busy right now; try again shortly.',
      { retryAfter },
    )
    response.headers.set('Retry-After', String(retryAfter))
    return response
  }
  if (error instanceof ProRequiredError) {
    const { requirement } = error
    return problem(
      c,
      403,
      PRO_REQUIRED_PROBLEM,
      'A higher edition is required',
      error.message,
      requirement.kind === 'limit'
        ? { limit: requirement.limit, max: requirement.max, edition: requirement.edition }
        : { feature: requirement.feature, edition: requirement.edition },
    )
  }
  if (error instanceof ManagedDownloaderError) {
    return problem(c, 403, 'managed-downloader', 'The downloader is managed by the license', error.message)
  }
  if (error instanceof ZpanAuthorizationError) {
    return problem(c, 422, 'zpan-authorization', 'The ZPan authorization is not usable', error.message)
  }
  if (error instanceof AliyunDriveAuthorizationError) {
    return problem(c, 422, 'aliyundrive-authorization', 'The Aliyun Drive authorization is not usable', error.message)
  }
  if (error instanceof SubtitleCredentialsRejectedError)
    return problem(
      c,
      422,
      'subtitle-credentials-rejected',
      'The subtitle site refused these credentials',
      error.message,
    )
  if (error instanceof ResourceNotFoundError) return problem(c, 404, 'not-found', error.message)
  if (error instanceof ResourceConflictError) return problem(c, 409, 'resource-conflict', error.message)
  if (error instanceof ResourceUnavailableError) return problem(c, 503, 'resource-unavailable', error.message)
  if (error instanceof ResourceUpstreamError)
    return problem(c, 502, 'upstream-unavailable', 'The upstream service is unavailable', error.message)
  const status = error instanceof StaleWriteError ? 412 : 500
  logRequestFailure(error, c, status)
  if (error instanceof StaleWriteError) {
    return problem(c, 412, 'precondition-failed', 'Precondition failed', error.message)
  }
  return problem(c, 500, 'internal-error', 'The request could not be completed')
})

export type AppType = typeof app
export { app }
