import { DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE } from '@server/kernel/http'
import {
  baseHeaders,
  dateTime,
  errors,
  headers,
  items,
  json,
  nullableDateTime,
  parameters,
  pathParameter,
  sessionSecurity,
  success,
  traceParameters,
} from '@server/kernel/openapi'
import { identityOpenApiPaths, identityOpenApiSchemas } from '@server/modules/identity'
import { backgroundTaskCollectionSchema, backgroundTaskRunSchema } from '@shared/background-tasks'
import {
  BOOK_LIBRARY_FORMATS,
  BOOK_LIBRARY_ORDER_BY,
  BOOK_LIBRARY_ORDERS,
  BOOK_READING_STATES,
} from '@shared/book-library'
import { DOWNLOAD_FAILURE_CODES, DOWNLOAD_STATUSES } from '@shared/downloads'
import { PRO_FEATURES } from '@shared/editions'
import {
  AUDIO_PREFERENCES,
  AUDIOBOOK_FORMATS,
  EBOOK_FORMATS,
  MUSIC_FORMATS,
  RETRY_INTERVALS,
  SUBTITLE_PREFERENCES,
  VIDEO_TIERS,
} from '@shared/fulfilment-rules'
import { SEARCH_STREAM_TYPE, searchLineSchema, searchQuerySchema } from '@shared/global-search'
import {
  ADDON_CONFIG_FIELD_TYPES,
  AVAILABILITY_STATES,
  DOWNLOAD_WORK_KINDS,
  INDEXER_KINDS,
  INDEXER_SERVED_KINDS,
  INGEST_ATTEMPT_KINDS,
  INGEST_ATTEMPT_STATUSES,
  LEFT_OUT_REASONS,
  SHARE_TRANSFER_FAILURES,
} from '@shared/types/acquisition'
import {
  EMBEDDED_TRACK_KINDS,
  LIBRARY_TITLE_KINDS,
  LIBRARY_TITLE_ORDER_BY,
  LIBRARY_TITLE_ORDERS,
  MEDIA_FILE_MEDIA_TYPES,
  METADATA_SAMPLE_PROVIDERS,
  MUSIC_LIBRARY_ALBUM_ORDER_BY,
  MUSIC_LIBRARY_ALBUM_ORDERS,
  STORAGE_SCAN_CANDIDATE_REASONS,
  STORAGE_SCAN_COLLECTION_TYPES,
  STORAGE_SCAN_FILE_STATUSES,
  STORAGE_SCAN_STATUSES,
} from '@shared/types/library'
import { METADATA_ADDON_IDS } from '@shared/types/metadata'
import {
  MEMBER_NOTIFICATION_EVENTS,
  NOTIFICATION_CHANNEL_KINDS,
  NOTIFICATION_EVENTS,
  NOTIFICATION_LANGUAGES,
} from '@shared/types/notifications'
import { HOSTED_FAILURES, HOSTED_QUEUE_REASONS } from '@shared/types/platform'
import {
  FULFILMENT_MESSAGES,
  REJECTION_REASONS,
  REQUEST_LIST_GROUPS,
  REQUEST_STAGES,
  REQUEST_STATUSES,
} from '@shared/types/requests'
import { LIBRARY_MARK_ORDERS, PLAYLIST_KINDS, PLAYLIST_MEDIA, PLAYLIST_ORDERS } from '@shared/types/shelf'
import {
  COOKIE_CLOUD_DRIVE_KINDS,
  DEVICE_DRIVES,
  FOLDER_STORAGE_KINDS,
  STORAGE_DIRECTORY_KEYS,
  STORAGE_KINDS,
} from '@shared/types/storage'
import {
  AUTHOR_FOLLOW_FORMATS,
  FILM_MATCH_SOURCES,
  IMPORT_LIST_FREQUENCIES,
  IMPORT_LIST_PROVIDERS,
  IMPORT_POLICIES,
  SUBSCRIPTION_MODES,
  SUBSCRIPTION_SCOPES,
  SUBSCRIPTION_SUBJECTS,
} from '@shared/types/subscriptions'
import { CALENDAR_MAX_RANGE_DAYS, MAX_WEEKLY_QUOTA } from '@shared/types/views'
import { z } from 'zod'
import { catalogOperations } from './catalog-contract'
import { catalogPathParameter, catalogQueryParameters, catalogSchemas } from './catalog-openapi'

const metadataDetailOperations = new Set([
  'getBook',
  'listBookEditions',
  'getBookAuthor',
  'listBookAuthorWorks',
  'listBookEditionsByIsbn',
  'getBookEdition',
  'getAlbum',
  'listAlbumEditions',
  'getAlbumEdition',
  'listAlbumEditionDiscs',
  'getAlbumEditionDisc',
  'listAlbumDiscTracks',
  'getAlbumDiscTrack',
  'getMusicArtist',
  'getMusicSourceItem',
  'getRecording',
])

const resourceInfo = {
  title: 'Airtrove Private Media Library',
  description:
    'A private media library and download desk for discovering movies, series, anime, music, and books, finding releases, and sending them to the downloaders an administrator shares with every user. Local roles and resource ownership restrict every operation.',
}
const publicErrors = {
  '400': { $ref: '#/components/responses/PublicBadRequest' },
  '500': { $ref: '#/components/responses/PublicInternalError' },
}
const operationSummaries: Record<string, string> = {
  listMedia: 'Search the configured media catalog',
  getTorrent: 'Get a release found by a search (administrators)',
  listDownloads: 'List remote downloads owned by the caller',
  createDownload: 'Create a download from an opaque resource reference (administrators)',
  getDownload: 'Get an owned download',
}

export function openapiDocument(config: { resourceUrl: string }) {
  const sessionPaths = sessionApiPaths()
  return withContractConventions({
    openapi: '3.1.0',
    info: {
      ...resourceInfo,
      version: '2.0.0',
      license: { name: 'AGPL-3.0-only', identifier: 'AGPL-3.0-only' },
    },
    servers: [{ url: config.resourceUrl }],
    tags: [
      {
        name: 'catalog',
        description: 'Read catalog titles, editions, recordings, and their parent-scoped relationships.',
      },
      { name: 'charts', description: 'Read chart definitions, supported periods, and ranked catalog entries.' },
      {
        name: 'torrents',
        description: 'Query and inspect available BitTorrent resources before choosing a download destination.',
      },
      { name: 'library', description: 'Operate the signed-in user library and music collections.' },
      { name: 'connectors', description: 'Operate signed-in user connector projections.' },
      {
        name: 'configuration',
        description:
          'Manage connection settings. Administrators manage indexers, media sources, storages, and downloaders; other users read only the enabled storages and downloaders they can choose.',
      },
      { name: 'downloads', description: 'Create, inspect, and manage owned downloads.' },
      {
        name: 'requests',
        description: 'Ask for media; administrators approve, reject, and fulfil requests with a download.',
      },
      {
        name: 'stremio',
        description: "The built-in Stremio addon: the signed-in user's install link and its token.",
      },
      {
        name: 'media-files',
        description:
          'The media index: film and episode files archived to a storage, located by TMDB or IMDb id (administrators).',
      },
      {
        name: 'availability',
        description:
          'What members can watch: whether a film, series, season or episode is in the drive, downloading or requested, and how to play it.',
      },
      {
        name: 'playback',
        description:
          "Playing on the web: the caller's place in a film or episode (the built-in Jellyfin server's play state, shared with Jellyfin clients), subtitles stored next to a video, and the default player.",
      },
      {
        name: 'subscriptions',
        description:
          "The caller's follows of artists, authors and series, and the outside lists it syncs. A follow tells the caller of new works (`notify`) or requests them as the caller (`auto`), under approval and the weekly quota. Ending a follow or removing an outside list withdraws the requests it made that have not started downloading; a request another of the caller's follows or lists also asks for stays.",
      },
      {
        name: 'app-passwords',
        description:
          'Passwords people create to sign in to the built-in Jellyfin server at /jellyfin from Jellyfin clients.',
      },
      {
        name: 'storage-scans',
        description:
          'Scans of a storage folder that add the videos found there to the built-in Jellyfin libraries (administrators).',
      },
      { name: 'system', description: 'Public service metadata and health.' },
    ],
    paths: {
      ...sessionPaths,
      '/search': {
        get: {
          operationId: 'listSearchResults',
          summary: 'Stream first-page results from the selected catalogs',
          tags: ['catalog'],
          security: sessionSecurity,
          parameters: [
            ...parameters,
            ...Object.entries(searchQuerySchema.shape).map(([name, schema]) => ({
              name,
              in: 'query',
              required: name === 'q',
              schema: z.toJSONSchema(schema),
            })),
          ],
          responses: {
            '200': {
              description:
                'One newline-delimited JSON object per selected group, in completion order. Each line has items and a first-page count, or a failure marker for that group. Both all and pick return each selected group’s first page.',
              headers: headers(),
              content: { [SEARCH_STREAM_TYPE]: { schema: { $ref: '#/components/schemas/SearchResultLine' } } },
            },
            ...errors,
          },
        },
      },
      '/book-covers/douban': doubanCoverPath(),
      '/downloaders': {
        ...sessionPaths['/downloaders'],
        get: {
          operationId: 'listDownloaders',
          summary: 'List downloaders (administrators) or the enabled downloader choices (other users)',
          description:
            'With include=totals, an administrator also gets each online node’s own totals, which the instance asks the nodes for in parallel and does not store.',
          tags: ['configuration'],
          security: sessionSecurity,
          parameters: [...parameters, queryParameter('include', { type: 'string', enum: ['totals'] })],
          responses: { '200': success('#/components/schemas/DownloaderCollection'), ...errors },
        },
      },
      '/downloaders/{id}': {
        ...sessionPaths['/downloaders/{id}'],
        get: {
          operationId: 'getDownloader',
          summary: 'Get a downloader (administrators) or an enabled downloader choice (other users)',
          tags: ['configuration'],
          security: sessionSecurity,
          parameters: [...parameters, pathParameter('id')],
          responses: { '200': success('#/components/schemas/Downloader'), ...errors },
        },
      },
      '/indexer-addon-manifest': {
        get: {
          operationId: 'getIndexerAddonManifest',
          summary: "Read an Anynab addon's manifest before adding it as an indexer (administrators)",
          description:
            'Reads the manifest at the addon URL and names the indexer already added for the same addon, if any. A URL that does not answer with a manifest of a supported Anynab version is answered with 422 indexer-refused, as is creating or moving an Anynab indexer to such a URL.',
          tags: ['configuration'],
          security: sessionSecurity,
          'x-local-role': 'admin',
          parameters: [
            ...parameters,
            queryParameter('url', { type: 'string', maxLength: 2000 }, true),
            {
              ...queryParameter('indexerId', { type: 'string', format: 'uuid' }),
              description: 'The indexer being edited, which is not its own duplicate.',
            },
          ],
          responses: {
            '200': success('#/components/schemas/IndexerAddonManifest'),
            ...errors,
            '422': problemResponse('indexer-refused: the URL is not an Anynab addon Airtrove can speak to'),
          },
        },
      },
      '/torrents': {
        get: {
          operationId: 'listTorrents',
          summary: 'Search the indexers for releases (administrators)',
          description:
            'A search for a work by mediaKey that accepts application/x-ndjson is answered as it runs, one ReleaseSearchEvent per line: every eligible indexer is asked at once and each page an indexer answers is sent as it arrives. A problem found before the first line is answered as application/problem+json; one found later ends the stream with a problem line.',
          tags: ['torrents'],
          security: sessionSecurity,
          parameters: [...torrentQueryParameters(), ...paginationParameters()],
          responses: {
            '200': {
              ...success('#/components/schemas/TorrentCollection'),
              content: {
                ...success('#/components/schemas/TorrentCollection').content,
                'application/x-ndjson': {
                  schema: { $ref: '#/components/schemas/ReleaseSearchEvent' },
                  description: 'One ReleaseSearchEvent per line.',
                },
              },
            },
            ...errors,
          },
        },
      },
      '/torrents/{torrentId}': {
        get: {
          operationId: 'getTorrent',
          summary: 'Get a release found by a search and a user-bound download reference (administrators)',
          tags: ['torrents'],
          security: sessionSecurity,
          parameters: [
            ...parameters,
            pathParameter('torrentId', {
              type: 'string',
              pattern: '^torrent:[0-9a-f]{64}$',
            }),
            queryParameter('mediaKey', { type: 'string', maxLength: 300 }),
            queryParameter('target', { type: 'string', enum: ['music', 'ebook', 'audiobook'] }),
          ],
          responses: { '200': success('#/components/schemas/TorrentResourceRef'), ...errors },
        },
      },
      '/downloads': {
        get: {
          ...listOperation('listDownloads', '#/components/schemas/DownloadCollection'),
          parameters: [
            ...parameters,
            { name: 'status', in: 'query', schema: { $ref: '#/components/schemas/DownloadStatus' } },
            queryParameter('include', { type: 'string', enum: ['work'] }),
            queryParameter('language', { type: 'string', minLength: 2 }),
            { $ref: '#/components/parameters/Page' },
            { $ref: '#/components/parameters/PageSize' },
          ],
        },
        post: createOperation('createDownload', '#/components/schemas/CreateDownload', '#/components/schemas/Download'),
      },
      '/download-overview': {
        get: {
          operationId: 'getDownloadOverview',
          summary: 'Count the caller’s downloads by status and the running downloads’ speed',
          tags: ['downloads'],
          security: sessionSecurity,
          parameters,
          responses: { '200': success('#/components/schemas/DownloadOverview'), ...errors },
        },
      },
      '/downloads/{downloadId}': {
        get: {
          ...getOperation('getDownload', 'downloadId', '#/components/schemas/Download'),
          description:
            'Read an owned remote task or an unexpired local download. Local downloads are temporary and are not included in the remote task collection.',
          parameters: [...parameters, pathParameter('downloadId', { type: 'string', minLength: 1 })],
          responses: {
            '200': success('#/components/schemas/Download'),
            '410': problemResponse('Local download expired or invalid'),
            ...errors,
          },
        },
        delete: managedDownloadOperation('deleteDownload', '204'),
      },
      '/downloads/{downloadId}/content': {
        get: {
          operationId: 'getLocalDownloadContent',
          summary: 'Read a file using a temporary local download capability',
          description:
            'Use the exact href returned by createDownload when downloaderId is omitted. Possession of the unexpired encrypted ID authorizes this file read without cookies. Do not send Airtrove credentials to any other origin. Magnet sources have no file content.',
          tags: ['downloads'],
          security: [],
          parameters: [...parameters, pathParameter('downloadId', { type: 'string', minLength: 1 })],
          responses: {
            '200': {
              description: 'File attachment; upstream URLs and headers are not exposed',
              headers: { ...headers(), 'Content-Disposition': { schema: { type: 'string' } } },
              content: {
                'application/x-bittorrent': { schema: { type: 'string', format: 'binary' } },
                'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
                'audio/mpeg': { schema: { type: 'string', format: 'binary' } },
              },
            },
            '404': problemResponse('Source has no file content'),
            '410': problemResponse('Source expired or invalid'),
            '502': problemResponse('Source file unavailable'),
            ...publicErrors,
          },
        },
      },
      '/downloads/{downloadId}/suspension': managedSingletonPath('DownloadSuspension'),
      '/downloads/{downloadId}/cancellation': managedSingletonPath('DownloadCancellation', false),
      '/downloads/{downloadId}/retries': {
        post: {
          ...managedDownloadOperation('createDownloadRetry', '200'),
          description:
            'Runs a failed or canceled release download again as a new Download with the same release and storage, on the same downloader unless `downloaderId` names another. The earlier Download is deleted and the request it fulfils moves to the new one.',
          requestBody: {
            required: false,
            content: { 'application/json': { schema: { $ref: '#/components/schemas/DownloadRetryInput' } } },
          },
          responses: {
            '201': {
              ...success('#/components/schemas/Download'),
              description: 'The new Download',
              headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
            },
            ...errors,
          },
        },
      },
      '/media-files': mediaFileCollectionPath(),
      '/media-files/{fileId}': mediaFilePath(),
      '/media-files/{fileId}/stream': mediaFileStreamPath(),
      '/media-files/{fileId}/stream/hls/{part}': mediaFileStreamPartPath(),
      '/library-tracks/{trackId}/stream': libraryTrackStreamPath(),
      '/media-files/{fileId}/content': bookFileContentPath(),
      '/media-files/{fileId}/play-addresses': playAddressPath(),
      '/play-addresses/{ticket}': playPath('getPlayAddress'),
      '/play-addresses/{ticket}/{fileName}': playPath('getNamedPlayAddress'),
      '/play-addresses/{ticket}/hls/{part}': playPartPath(),
      '/playlist-covers/{playlistId}/{file}': playlistCoverPath(),
      '/library-titles': libraryTitlesPath(),
      '/recent-library-titles': recentLibraryTitlesPath(),
      '/availability': titleAvailabilityPath(),
      '/availability/series/{tmdbId}/seasons/{seasonNumber}': seasonAvailabilityPath(),
      '/continue-watching': continueWatchingPath(),
      '/movie-playback-states/{tmdbId}': playbackPath('Movie', [
        pathParameter('tmdbId', { type: 'integer', minimum: 1 }),
      ]),
      '/series-playback-states/{tmdbId}': seriesPlaybackPath(),
      '/series-playback-states/{tmdbId}/seasons/{seasonNumber}/episodes/{episodeNumber}': playbackPath('Episode', [
        pathParameter('tmdbId', { type: 'integer', minimum: 1 }),
        pathParameter('seasonNumber', { type: 'integer', minimum: 0 }),
        pathParameter('episodeNumber', { type: 'integer', minimum: 0 }),
      ]),
      '/media-files/{fileId}/subtitles': fileSubtitlesPath(),
      '/media-files/{fileId}/embedded-tracks': embeddedTracksPath(),
      '/subtitles/{subtitleId}/vtt': subtitleVttPath(),
      '/account/player-preferences': playerPreferencesPath(),
      '/account/metadata-preferences': memberMetadataPreferencesPath(),
      ...identityOpenApiPaths().account,
      ...notificationPaths(),
      ...subscriptionPaths(),
      ...identityOpenApiPaths().apiKeys,
      ...identityOpenApiPaths().appPasswords,
      '/storage-scans': storageScanCollectionPath(),
      '/storage-scans/{scanId}': storageScanItemPath(),
      '/live': livePath(),
      ...storageScanFilePaths(),
      ...downloadTaskPaths(),
      '/requests': requestCollectionPath(),
      '/requests/{requestId}': requestItemPath(),
      '/requests/{requestId}/approval': requestDecisionPath('approval'),
      '/requests/{requestId}/rejection': requestDecisionPath('rejection'),
      ...requestFulfilmentPaths(),
      '/storages': storageCollectionPath(),
      '/storages/{storageId}': storageItemPath(),
      '/storages/{storageId}/health': storageHealthPath(),
      '/zpan-authorization': zpanAuthorizePath(),
      '/storages/zpan/callback': zpanCallbackPath(),
      '/google-drive-authorizations': googleDriveAuthorizationCollectionPath(),
      '/storages/google-drive/callback': googleDriveCallbackPath(),
      '/onedrive-authorizations': oneDriveAuthorizationCollectionPath(),
      '/storages/onedrive/callback': oneDriveCallbackPath(),
      '/aliyundrive-authorizations': aliyunDriveAuthorizationCollectionPath(),
      '/storages/aliyundrive/callback': aliyunDriveCallbackPath(),
      '/drive-authorizations': driveAuthorizationPath(false),
      '/drive-authorization-checks': driveAuthorizationPath(true),
      '/aliyundrive-scans': aliyunDriveScanCollectionPath(),
      '/aliyundrive-scan-checks': aliyunDriveScanCheckPath(),
      '/storage-folder-listings': storageFolderListingPath(),
      '/storage-tests': storageTestPath(),
      '/cookie-cloud': storageCookieCloudPath(),
      '/storage-routing': storageRoutingPath(),
      '/downloaders/{downloaderId}/join-codes': downloaderJoinCodesPath(),
      '/downloaders/{downloaderId}/join-codes/{codeId}': downloaderJoinCodePath(),
      '/downloaders/{downloaderId}/nodes/{keyThumbprint}': downloaderNodePath(),
      '/downloaders/joins': downloaderJoinsPath(),
      '/license': licensePath(),
      '/license/certificate-image': licenseCertificateImagePath(),
      '/license/syncs': licenseSyncsPath(),
      '/license/syncs/{syncId}': licenseSyncPath(),
      '/license/claims': licenseClaimsPath(),
      '/license/claims/{claimId}': licenseClaimPath(),
      '/hash-cache-settings': hashCacheSettingsPath(),
      '/edition': editionPath(),
      '/onboarding': onboardingPath(),
      '/version': versionPath(),
      '/instance-settings': instanceSettingsPath(),
      '/downloader-order': downloaderOrderPath(),
      '/downloaders/{downloaderId}/session': downloaderSessionPath(),
      '/downloads/{downloadId}/manifest': downloadManifestPath(),
      '/downloads/{downloadId}/upload-challenges': downloadUploadChallengesPath(),
      '/downloads/{downloadId}/uploads/{uploadId}': downloadUploadItemPath(),
      '/downloads/{downloadId}/uploads/{uploadId}/parts/{partNumber}': downloadUploadPartPath(),
      '/downloads/{downloadId}/uploads/{uploadId}/part-grants': downloadUploadPartGrantsPath(),
      '/downloads/{downloadId}/uploads/{uploadId}/completion': downloadUploadCompletionPath(),
      '/downloads/{downloadId}/uploads/{uploadId}/cancellation': downloadUploadCancellationPath(),
      '/downloads/{downloadId}/stream-pieces/{piece}': downloadStreamPiecePath(),
      '/downloads/{downloadId}/files': downloadFileCollectionPath(),
      '/downloads/{downloadId}/files/{fileIdx}/stream': downloadFileStreamPath(),
      '/stremio-addon': stremioAddonPath(),
      '/stremio-addon/tokens': stremioAddonTokensPath(),
      '/stremio-addon/tokens/{tokenId}': stremioAddonTokenPath(),
    } as Record<string, Record<string, unknown>>,
    components: {
      securitySchemes: {
        accountSession: {
          type: 'apiKey',
          in: 'cookie',
          name: '__Secure-app.session_token',
          description: 'Account session established by signing in to Airtrove.',
        },
        apiKey: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'atk_...',
          description: 'Personal API key created by an administrator in Settings for scripts or agents.',
        },
        nodeDpop: {
          type: 'apiKey',
          in: 'header',
          name: 'DPoP',
          description:
            'A DPoP proof (RFC 9449) signed with EdDSA by the node key: typ dpop+jwt, the public JWK in its header, and jti, htm, htu (ws/wss written as http/https) and iat within 60 seconds. A jti is accepted once.',
        },
        uploadBearer: {
          type: 'http',
          scheme: 'bearer',
          description:
            'A download token is scoped to one task and storage. A relayed upload part takes only its own narrower bearer supplied in the part grant.',
        },
      },
      parameters: {
        IfMatch: {
          name: 'If-Match',
          in: 'header',
          required: true,
          schema: { type: 'string', minLength: 1 },
        },
        ConditionalIfMatch: {
          name: 'If-Match',
          in: 'header',
          required: false,
          description:
            'The ETag of the representation the change was made from, as a GET of the same URI returns it. When sent to a resource the caller can read there, the change applies only while that GET still returns this ETag, and otherwise answers 412.',
          schema: { type: 'string', minLength: 1 },
        },
        IdempotencyKey: {
          name: 'Idempotency-Key',
          in: 'header',
          required: true,
          schema: { type: 'string', minLength: 1, maxLength: 200 },
        },
        Traceparent: {
          name: 'traceparent',
          in: 'header',
          required: false,
          description: 'Optional W3C Trace Context parent. Invalid values are ignored and replaced at the boundary.',
          schema: { type: 'string', pattern: '^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$' },
        },
        Tracestate: {
          name: 'tracestate',
          in: 'header',
          required: false,
          description: 'Optional W3C vendor trace state propagated only with valid trace context.',
          schema: { type: 'string', minLength: 1, maxLength: 512 },
        },
        Page: { name: 'page', in: 'query', schema: { type: 'integer', minimum: 1, default: 1 } },
        PageSize: { name: 'pageSize', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 } },
        PageSizeLarge: {
          name: 'pageSize',
          in: 'query',
          schema: { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE, default: DEFAULT_PAGE_SIZE },
        },
      },
      headers: {
        RequestId: { schema: { type: 'string', format: 'uuid' } },
        Location: { schema: { type: 'string', format: 'uri' } },
        Link: { schema: { type: 'string' } },
        ETag: {
          description:
            'The version of the representation, sent back in If-Match to change it; sent with Cache-Control no-transform.',
          schema: { type: 'string' },
        },
        CacheControl: {
          description: 'no-transform beside an ETag, so Cloudflare compression keeps the ETag strong for If-Match.',
          schema: { type: 'string' },
          example: 'no-transform',
        },
        Challenge: {
          description:
            'The challenge of the scheme the operation requires: `Session` for an account session, which signing in to Airtrove sets as a cookie; `Bearer` for an upload, agent, or app token; `DPoP` for a download node.',
          schema: { type: 'string', minLength: 1 },
          example: 'Session realm="api"',
        },
        WwwAuthenticate: {
          description: 'DPoP challenge naming the proof algorithm a download node must sign with.',
          schema: { type: 'string', pattern: '^DPoP(?: |$)' },
          example: 'DPoP algs="EdDSA"',
        },
      },
      responses: {
        BadRequest: problemResponse('Invalid protocol request'),
        Unauthorized: problemResponse('Authentication required', 'any'),
        Forbidden: problemResponse('Authorization denied'),
        NotFound: problemResponse('Resource not found'),
        MetadataItemNotFound: problemResponse(
          'Resource not found, or request-item-unknown when the metadata source has no such id. For request-item-unknown, detail carries the source’s message.',
        ),
        MetadataSourceUnavailable: problemResponse(
          'Upstream unavailable, or request-source-off when an administrator must enable the source in Settings › Metadata.',
        ),
        Conflict: problemResponse('Resource conflict'),
        PreconditionFailed: problemResponse('Precondition failed'),
        PreconditionRequired: problemResponse('Precondition required'),
        UnsupportedMediaType: problemResponse('Request media type is not supported'),
        ValidationError: problemResponse('Request validation failed'),
        TooManyRequests: problemResponse('The upstream or application rate limit was exceeded'),
        BadGateway: problemResponse('An upstream service could not complete the request'),
        ServiceUnavailable: problemResponse('A required service is not configured or is unavailable'),
        InternalError: problemResponse('Unexpected server failure'),
        PublicBadRequest: problemResponse('Malformed public request'),
        PublicInternalError: problemResponse('Unexpected server failure'),
      },
      schemas: schemas(),
    },
  })
}

type SessionOperation = readonly [
  method: 'get' | 'post' | 'put' | 'patch' | 'delete' | 'head',
  path: string,
  operationId: string,
  summary: string,
  tag:
    | 'catalog'
    | 'charts'
    | 'requests'
    | 'torrents'
    | 'library'
    | 'connectors'
    | 'configuration'
    | 'downloads'
    | 'system',
  policy?: 'admin' | 'public',
]

const sessionOperations: SessionOperation[] = [
  [
    'get',
    '/background-tasks',
    'listBackgroundTasks',
    'List background task schedules and latest runs',
    'system',
    'admin',
  ],
  [
    'post',
    '/background-tasks/{taskId}/runs',
    'createBackgroundTaskRun',
    'Queue a background task to run now',
    'system',
    'admin',
  ],
  [
    'get',
    '/background-tasks/{taskId}/runs/{runId}',
    'getBackgroundTaskRun',
    'Read one run of a background task',
    'system',
    'admin',
  ],
  ['get', '/', 'getResourceServer', 'Get Resource Server discovery metadata', 'system', 'public'],
  ['get', '/health', 'getServiceHealth', 'Get service health', 'system', 'public'],
  ['get', '/openapi.json', 'getOpenApiDocument', 'Get the complete OpenAPI document', 'system', 'public'],
  ['get', '/docs', 'getApiReference', 'View the interactive API reference', 'system', 'public'],
  ...catalogOperations.map(
    ([path, operationId, summary, _schema, tag]) => ['get', path, operationId, summary, tag] as const,
  ),
  ['get', '/library-items', 'listLibraryResources', 'List library resources', 'library'],
  ['get', '/library-states', 'listLibraryStates', 'List library resource states', 'library'],
  [
    'get',
    '/calendar-entries',
    'listCalendarEntries',
    'List release and air dates of saved and followed titles',
    'library',
  ],
  ['put', '/library-items/{mediaKey}', 'replaceLibraryResource', 'Create or replace a library resource', 'library'],
  ['delete', '/library-items/{mediaKey}', 'deleteLibraryResource', 'Delete a library resource', 'library'],
  ['get', '/favorite-songs', 'listFavoriteSongs', 'List the songs you liked, latest first', 'library'],
  ['put', '/favorite-songs/{mediaKey}', 'replaceFavoriteMusicTrack', 'Like a song', 'library'],
  ['delete', '/favorite-songs/{mediaKey}', 'deleteFavoriteMusicTrack', 'Unlike a song', 'library'],
  ['get', '/connector-providers', 'listConnectorProviders', 'List connector providers', 'connectors'],
  ['get', '/connectors', 'listConnectors', 'List connectors', 'connectors'],
  ['post', '/connectors', 'createConnector', 'Create a connector', 'connectors'],
  ['get', '/connectors/{id}', 'getConnector', 'Get a connector', 'connectors'],
  [
    'put',
    '/film-matches/{source}/{sourceId}',
    'replaceFilmMatch',
    'Correct the title a film entry stands for',
    'connectors',
  ],
  ['get', '/music-profiles', 'listMusicProfiles', 'Find public profiles on a music service', 'connectors'],
  ['post', '/trakt-logins', 'createTraktLogin', 'Start a Trakt sign-in', 'connectors'],
  ['get', '/trakt-logins/{id}', 'getTraktLogin', 'Check a Trakt sign-in', 'connectors'],
  ['get', '/import-lists', 'listImportLists', 'List followed lists', 'connectors'],
  ['post', '/import-lists', 'createImportList', 'Follow a public list', 'connectors'],
  ['get', '/import-lists/{id}', 'getImportList', 'Get a followed list', 'connectors'],
  ['patch', '/import-lists/{id}', 'updateImportList', 'Update a followed list', 'connectors'],
  [
    'delete',
    '/import-lists/{id}',
    'deleteImportList',
    'Stop following a list; the requests its sync made that have not started downloading are withdrawn',
    'connectors',
  ],
  ['post', '/import-lists/{id}/syncs', 'createImportListSync', 'Sync a followed list now', 'connectors'],
  ['get', '/import-lists/{id}/syncs/{syncId}', 'getImportListSync', 'Read one sync of a followed list', 'connectors'],
  ['patch', '/connectors/{id}', 'updateConnector', 'Update a connector', 'connectors'],
  ['delete', '/connectors/{id}', 'deleteConnector', 'Delete a connector', 'connectors'],
  ['post', '/connector-sync-jobs', 'createConnectorSyncJob', 'Create a connector sync job', 'connectors'],
  ['get', '/connector-sync-jobs/{id}', 'getConnectorSyncJob', 'Get a connector sync job', 'connectors'],
  ['get', '/connectors/{id}/playlists', 'listConnectorPlaylists', 'List connector playlists', 'connectors'],
  [
    'put',
    '/connectors/{id}/playlist-selection',
    'replaceConnectorPlaylistSelection',
    'Replace the selected-playlist policy',
    'connectors',
  ],
  [
    'get',
    '/connectors/{id}/playlist-selection',
    'getConnectorPlaylistSelection',
    'Read the selected-playlist policy',
    'connectors',
  ],
  ['get', '/config', 'getAppConfig', 'Read runtime configuration', 'configuration'],
  ['get', '/indexers', 'listIndexers', 'List indexers', 'configuration', 'admin'],
  ['get', '/indexers/{id}', 'getIndexer', 'Get an indexer', 'configuration', 'admin'],
  ['post', '/indexers', 'createIndexer', 'Create an indexer', 'configuration', 'admin'],
  ['patch', '/indexers/{id}', 'updateIndexer', 'Update an indexer', 'configuration', 'admin'],
  ['delete', '/indexers/{id}', 'deleteIndexer', 'Delete an indexer', 'configuration', 'admin'],

  ['get', '/indexers/{id}/health', 'getIndexerHealth', 'Read current connection health', 'configuration', 'admin'],
  [
    'get',
    '/indexer-activity',
    'listIndexerActivity',
    "Read every indexer's health history and weekly stats",
    'configuration',
    'admin',
  ],
  ['get', '/fulfilment-rules', 'getFulfilmentRules', 'Read the fulfilment rules', 'configuration', 'admin'],
  ['put', '/fulfilment-rules', 'replaceFulfilmentRules', 'Replace the fulfilment rules', 'configuration', 'admin'],
  [
    'put',
    '/request-policies/{userId}',
    'replaceRequestPolicy',
    "Replace a member's approval policy",
    'configuration',
    'admin',
  ],
  ['get', '/collections', 'listCollections', 'List the collections: film series and smart collections', 'library'],
  ['get', '/collections/{collectionId}', 'getCollection', 'Get a collection with its parts in order', 'library'],
  [
    'get',
    '/tmdb-collections/{tmdbCollectionId}',
    'getTmdbCollection',
    'Get a TMDB film series with what the library holds of it',
    'library',
  ],
  ['get', '/library-albums', 'listLibraryAlbums', 'List the albums the drive holds, newest first', 'library'],
  ['get', '/library-artists', 'listLibraryArtists', 'List the artists with albums in the drive', 'library'],
  ['get', '/library-tracks', 'listLibraryTracks', 'List the songs the drive holds', 'library'],
  ['get', '/music-page-states/{mediaKey}', 'getMusicPageState', 'Get a member’s music detail page state', 'library'],
  ['get', '/library-books', 'listLibraryBooks', 'List the books the drive holds, with your progress', 'library'],
  [
    'get',
    '/library-books/{mediaKey}',
    'getLibraryBook',
    "Get a held book's files and your progress in each format",
    'library',
  ],
  [
    'put',
    '/library-books/{mediaKey}/progress/{format}',
    'replaceBookProgress',
    'Save where you are in one format of a book',
    'library',
  ],
  [
    'get',
    '/media-files/{fileId}/annotations',
    'listBookAnnotations',
    'List your highlights and notes in an ebook file',
    'library',
  ],
  [
    'post',
    '/media-files/{fileId}/annotations',
    'createBookAnnotation',
    'Highlight a passage of an ebook file, with a note if you like',
    'library',
  ],
  [
    'get',
    '/media-files/{fileId}/annotations/{annotationId}',
    'getBookAnnotation',
    'Read one highlight and its note',
    'library',
  ],
  [
    'patch',
    '/media-files/{fileId}/annotations/{annotationId}',
    'updateBookAnnotation',
    "Change a highlight's colour or note",
    'library',
  ],
  [
    'delete',
    '/media-files/{fileId}/annotations/{annotationId}',
    'deleteBookAnnotation',
    'Remove a highlight and its note',
    'library',
  ],
  [
    'get',
    '/library-tracks/{trackId}/lyrics',
    'getLibraryTrackLyrics',
    'Read the lyrics of a song the drive holds',
    'library',
  ],
  ['get', '/library-albums/{mediaKey}', 'getLibraryAlbum', "Get an album's tracks in the drive, in order", 'library'],
  ['get', '/playlists', 'listPlaylists', 'List your playlists', 'library'],
  ['post', '/playlists', 'createPlaylist', 'Create a playlist', 'library'],
  [
    'post',
    '/playlists/{playlistId}/requests',
    'createPlaylistRequests',
    'Request the matched songs of a playlist the library does not hold',
    'library',
  ],
  ['get', '/playlists/{playlistId}', 'getPlaylist', 'Get a playlist with its entries in order', 'library'],
  ['delete', '/playlists/{playlistId}', 'deletePlaylist', 'Delete a playlist', 'library'],
  [
    'post',
    '/playlists/{playlistId}/entries',
    'createPlaylistEntries',
    'Add titles at the end of a playlist',
    'library',
  ],
  ['get', '/playlists/{playlistId}/entries/{entryId}', 'getPlaylistEntry', 'Read one entry of a playlist', 'library'],
  [
    'patch',
    '/playlists/{playlistId}/entries/{entryId}',
    'updatePlaylistEntry',
    'Move an entry of a playlist',
    'library',
  ],
  [
    'delete',
    '/playlists/{playlistId}/entries/{entryId}',
    'deletePlaylistEntry',
    'Remove an entry from a playlist',
    'library',
  ],
  ['get', '/members', 'listMembers', "List the library's members", 'configuration', 'admin'],
  ['get', '/members/{userId}', 'getMember', 'Get a member with their activity and devices', 'configuration', 'admin'],
  [
    'patch',
    '/members/{userId}',
    'updateMember',
    "Change a member's approval, weekly quotas or role",
    'configuration',
    'admin',
  ],
  [
    'delete',
    '/members/{userId}',
    'deleteMember',
    'Remove a member; their data is deleted 30 days later',
    'configuration',
    'admin',
  ],
  [
    'post',
    '/invitations',
    'createMemberInvitation',
    'Add someone by email invite, so they choose their own password',
    'configuration',
    'admin',
  ],
  [
    'delete',
    '/invitations/{invitationId}',
    'deleteMemberInvitation',
    'Cancel an invitation and the member it made',
    'configuration',
    'admin',
  ],

  ['get', '/media-sources', 'listMediaSources', 'List media sources', 'configuration', 'admin'],
  ['get', '/media-sources/{id}', 'getMediaSource', 'Get a media source', 'configuration', 'admin'],
  ['post', '/media-sources', 'createMediaSource', 'Create a media source', 'configuration', 'admin'],
  ['patch', '/media-sources/{id}', 'updateMediaSource', 'Update a media source', 'configuration', 'admin'],
  ['delete', '/media-sources/{id}', 'deleteMediaSource', 'Delete a media source', 'configuration', 'admin'],

  [
    'get',
    '/media-sources/{id}/health',
    'getMediaSourceHealth',
    'Read current connection health',
    'configuration',
    'admin',
  ],

  ['get', '/metadata-addons', 'listMetadataAddons', 'List the optional metadata providers', 'configuration', 'admin'],
  [
    'patch',
    '/metadata-addons/{id}',
    'updateMetadataAddon',
    'Turn an optional metadata provider on or off',
    'configuration',
    'admin',
  ],
  [
    'get',
    '/metadata-samples/{provider}',
    'getMetadataSample',
    'Read a sample through a metadata provider',
    'configuration',
    'admin',
  ],
  ['get', '/metadata-preferences', 'getMetadataPreferences', 'Read the metadata preferences', 'configuration', 'admin'],
  [
    'patch',
    '/metadata-preferences',
    'updateMetadataPreferences',
    'Update the metadata preferences',
    'configuration',
    'admin',
  ],
  ['post', '/metadata-refreshes', 'createMetadataRefresh', 'Refresh library metadata now', 'configuration', 'admin'],
  [
    'get',
    '/subtitle-preferences',
    'getSubtitlePreferences',
    'Read which subtitles Airtrove looks for',
    'configuration',
    'admin',
  ],
  [
    'patch',
    '/subtitle-preferences',
    'updateSubtitlePreferences',
    'Change which subtitles Airtrove looks for, and machine translation',
    'configuration',
    'admin',
  ],
  ['get', '/subtitle-sources', 'listSubtitleSources', 'List the subtitle sites', 'configuration', 'admin'],
  [
    'patch',
    '/subtitle-sources/{id}',
    'updateSubtitleSource',
    "Set a subtitle site's credentials, or turn it on or off",
    'configuration',
    'admin',
  ],
  [
    'get',
    '/subtitle-coverage',
    'getSubtitleCoverage',
    'Read how much of the library has Chinese subtitles',
    'configuration',
    'admin',
  ],
  [
    'get',
    '/missing-subtitles',
    'listMissingSubtitles',
    'List the films and episodes still without a Chinese subtitle',
    'configuration',
    'admin',
  ],
  [
    'post',
    '/subtitle-searches',
    'createSubtitleSearch',
    'Look again for every missing Chinese subtitle',
    'configuration',
    'admin',
  ],

  ['get', '/downloaders', 'listDownloaders', 'List downloaders', 'configuration'],
  ['get', '/downloaders/{id}', 'getDownloader', 'Get a downloader', 'configuration'],
  ['post', '/downloaders', 'createDownloader', 'Create a downloader', 'configuration', 'admin'],
  ['patch', '/downloaders/{id}', 'updateDownloader', 'Update a downloader', 'configuration', 'admin'],
  ['delete', '/downloaders/{id}', 'deleteDownloader', 'Delete a downloader', 'configuration', 'admin'],

  [
    'get',
    '/downloaders/{id}/health',
    'getDownloaderHealth',
    'Read current connection health',
    'configuration',
    'admin',
  ],
]

const libraryFileId = { type: 'string', pattern: '^[0-9a-f]{32}$' }

function sessionApiPaths() {
  const paths: Record<string, Record<string, object>> = {}
  for (const [method, path, operationId, summary, tag, policy] of sessionOperations) {
    const pathParameters = [...path.matchAll(/\{([^}]+)\}/g)].map((match) =>
      sessionPathParameter(operationId, match[1] as string),
    )
    const security = policy === 'public' ? [] : sessionSecurity
    const successStatus = sessionSuccessStatus(operationId, method)
    const noContent = successStatus === '204'
    const operation: Record<string, unknown> = {
      operationId,
      summary,
      tags: [tag],
      security,
      parameters: [
        ...(policy === 'public' ? traceParameters : parameters),
        ...pathParameters,
        ...sessionQueryParameters(operationId),
        ...(operationId === 'createConnectorSyncJob' ? [{ $ref: '#/components/parameters/IdempotencyKey' }] : []),
      ],
      responses: {
        [successStatus]: noContent
          ? { description: 'Resource deleted', headers: headers() }
          : sessionSuccessResponse(operationId, successStatus === '201'),
        ...(policy === 'public' ? publicErrors : errors),
        ...(metadataDetailOperations.has(operationId)
          ? {
              '404': { $ref: '#/components/responses/MetadataItemNotFound' },
              '502': { $ref: '#/components/responses/MetadataSourceUnavailable' },
            }
          : {}),
      },
    }
    if (operationId === 'createImportListSync') {
      ;(operation.responses as Record<string, unknown>)['303'] = {
        description: 'A sync of this list is already queued or running; Location names it',
        headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
      }
    }

    if (policy === 'admin') operation['x-local-role'] = 'admin'
    if (operationId === 'createMemberInvitation') {
      operation.description =
        'Creates the invited member and mails a link that lets them choose their own password, valid for seven days and once. The link is returned too, and mailed says whether this instance has a mail sender. On Community the answer is 403 with the problem type pro-required and feature emailInvites; an address that already belongs to a member answers 409 member-exists; inviting a member whose invitation is still waiting replaces that invitation.'
    }
    if (operationId === 'deleteMemberInvitation') {
      operation.description =
        'Cancels an invitation that is still waiting and removes the member it made, who never joined. A member who accepted their invitation is removed with deleteMember.'
    }
    if (operationId === 'listAlbums') {
      operation.description =
        'At least one of q, artist, title, genre, or year is required. Returns albums, independently of their release editions.'
      operation['x-query-constraint'] = { atLeastOne: ['q', 'artist', 'title', 'genre', 'year'] }
    }
    if (operationId === 'listBooks')
      operation.description = 'Provide exactly one of q, subject or author. Returns book works, not ISBN editions.'
    if (operationId === 'listChartEntries')
      operation.description =
        'Choose chartId and period from listCharts. Charts marked genres take a Deezer genre id as genre (0 is every genre); charts marked countries need a country. Screen charts use pageSize=20. Unsupported periods and irrelevant filters return 422. Totals are omitted when the provider does not report exact counts.'
    if (operationId === 'listMovies' || operationId === 'listSeries')
      operation.description =
        'Keyword search and browse filters are separate query modes; combining q with orderBy, genreId, originCountry, year, or ratingGte returns 422. Page size is 20.'
    const requestSchema = sessionRequestSchema(operationId)
    if (requestSchema) {
      operation.requestBody = {
        required: true,
        content:
          method === 'patch'
            ? { 'application/merge-patch+json': { schema: { $ref: requestSchema } } }
            : json({ $ref: requestSchema }),
      }
    }
    paths[path] ??= {}
    paths[path][method] = operation
  }
  return paths
}

function sessionSuccessStatus(operationId: string, method: SessionOperation[0]) {
  const overrides: Record<string, string> = {
    replaceConnectorPlaylistSelection: '200',
    createPlaylistRequests: '200',
    deleteConnector: '204',
    deleteImportList: '204',
    deleteIndexer: '204',
    deleteMember: '204',
    deleteMemberInvitation: '204',
    deletePlaylist: '204',
    deletePlaylistEntry: '204',
    updatePlaylistEntry: '200',
    deleteBookAnnotation: '204',
    deleteMediaSource: '204',
    deleteDownloader: '204',
    replaceFavoriteMusicTrack: '204',
    deleteFavoriteMusicTrack: '204',
    deleteLibraryResource: '204',
  }
  return overrides[operationId] ?? (method === 'post' ? '201' : '200')
}

const sessionResponseSchemaByOperation: Record<string, string> = {
  listBackgroundTasks: 'BackgroundTaskCollection',
  createBackgroundTaskRun: 'BackgroundTaskRun',
  getBackgroundTaskRun: 'BackgroundTaskRun',
  getMediaSourceHealth: 'Health',
  getIndexerHealth: 'Health',
  getDownloaderHealth: 'Health',
  getResourceServer: 'ResourceServerDiscovery',
  getServiceHealth: 'ServiceHealth',
  getOpenApiDocument: 'OpenApiDocument',
  ...Object.fromEntries(catalogOperations.map(([, operationId, , schema]) => [operationId, schema])),
  listLibraryResources: 'LibraryPage',
  listLibraryStates: 'LibraryStatePage',
  listCalendarEntries: 'CalendarEntryCollection',
  replaceLibraryResource: 'LibraryState',
  listFavoriteSongs: 'FavoriteSongCollection',
  createPlaylistRequests: 'PlaylistRequests',
  listConnectorProviders: 'ConnectorProviderCollection',
  listConnectors: 'ConnectorCollection',
  createConnector: 'Connector',
  getConnector: 'Connector',
  replaceFilmMatch: 'FilmMatchCorrection',
  listMusicProfiles: 'MusicProfileCollection',
  updateConnector: 'Connector',
  createTraktLogin: 'TraktLogin',
  getTraktLogin: 'TraktLogin',
  listImportLists: 'ImportListCollection',
  createImportList: 'ImportList',
  getImportList: 'ImportList',
  updateImportList: 'ImportList',
  createImportListSync: 'ImportListSync',
  getImportListSync: 'ImportListSync',
  createConnectorSyncJob: 'ConnectorSyncJobEnvelope',
  getConnectorSyncJob: 'ConnectorSyncJobEnvelope',
  listConnectorPlaylists: 'ConnectorPlaylistPage',
  replaceConnectorPlaylistSelection: 'PlaylistSelection',
  getConnectorPlaylistSelection: 'PlaylistSelection',
  getAppConfig: 'AppRuntimeConfig',
  listIndexers: 'IndexerCollection',
  getIndexer: 'Indexer',
  createIndexer: 'Indexer',
  updateIndexer: 'Indexer',
  listIndexerActivity: 'IndexerActivityCollection',

  getFulfilmentRules: 'FulfilmentRules',
  replaceFulfilmentRules: 'FulfilmentRules',
  replaceRequestPolicy: 'RequestPolicy',
  listCollections: 'CollectionCollection',
  getCollection: 'CollectionDetails',
  getTmdbCollection: 'CollectionDetails',
  listLibraryAlbums: 'LibraryAlbumPage',
  listLibraryArtists: 'LibraryArtistPage',
  listLibraryTracks: 'LibraryTrackPage',
  getLibraryAlbum: 'LibraryAlbumDetails',
  getLibraryTrackLyrics: 'TrackLyrics',
  getMusicPageState: 'MusicPageState',
  listLibraryBooks: 'LibraryBookPage',
  getLibraryBook: 'LibraryBookResponse',
  replaceBookProgress: 'BookProgress',
  listBookAnnotations: 'BookAnnotationCollection',
  createBookAnnotation: 'BookAnnotation',
  getBookAnnotation: 'BookAnnotation',
  updateBookAnnotation: 'BookAnnotation',
  listPlaylists: 'PlaylistCollection',
  createPlaylist: 'PlaylistDetails',
  getPlaylist: 'PlaylistPage',
  createPlaylistEntries: 'PlaylistDetails',
  getPlaylistEntry: 'PlaylistEntry',
  updatePlaylistEntry: 'PlaylistDetails',
  listMembers: 'MemberCollection',
  getMember: 'MemberDetail',
  updateMember: 'MemberDetail',
  createMemberInvitation: 'MemberInvitation',
  listMetadataAddons: 'MetadataAddonCollection',
  updateMetadataAddon: 'MetadataAddon',
  getMetadataSample: 'MetadataSample',
  getMetadataPreferences: 'MetadataPreferences',
  updateMetadataPreferences: 'MetadataPreferences',
  createMetadataRefresh: 'BackgroundTaskRun',
  getSubtitlePreferences: 'SubtitlePreferences',
  updateSubtitlePreferences: 'SubtitlePreferences',
  listSubtitleSources: 'SubtitleSourceCollection',
  updateSubtitleSource: 'SubtitleSource',
  getSubtitleCoverage: 'SubtitleCoverage',
  listMissingSubtitles: 'SubtitleMissingPage',
  createSubtitleSearch: 'BackgroundTaskRun',
  listMediaSources: 'MediaSourceCollection',
  getMediaSource: 'MediaSource',
  createMediaSource: 'MediaSource',
  updateMediaSource: 'MediaSource',
  listDownloaders: 'DownloaderCollection',
  getDownloader: 'Downloader',
  createDownloader: 'Downloader',
  updateDownloader: 'Downloader',
}

const sessionRequestSchemaByOperation: Record<string, string> = {
  replaceLibraryResource: '#/components/schemas/LibraryResourceStateInput',
  replaceFavoriteMusicTrack: '#/components/schemas/FavoriteTrackMutation',
  createConnector: '#/components/schemas/ConnectorInput',
  updateConnector: '#/components/schemas/ConnectorPatch',
  replaceFilmMatch: '#/components/schemas/FilmMatchInput',
  createImportList: '#/components/schemas/ImportListInput',
  updateImportList: '#/components/schemas/ImportListPatch',
  createConnectorSyncJob: '#/components/schemas/ConnectorSyncJobInput',
  replaceConnectorPlaylistSelection: '#/components/schemas/PlaylistSelectionInput',
  createIndexer: '#/components/schemas/IndexerInput',
  updateIndexer: '#/components/schemas/IndexerPatch',
  replaceFulfilmentRules: '#/components/schemas/FulfilmentRules',
  replaceBookProgress: '#/components/schemas/BookProgressInput',
  createBookAnnotation: '#/components/schemas/BookAnnotationInput',
  updateBookAnnotation: '#/components/schemas/BookAnnotationPatch',
  replaceRequestPolicy: '#/components/schemas/RequestPolicyInput',
  updateMember: '#/components/schemas/MemberPatch',
  createMemberInvitation: '#/components/schemas/MemberInvitationInput',
  updateMetadataAddon: '#/components/schemas/MetadataAddonPatch',
  updateMetadataPreferences: '#/components/schemas/MetadataPreferencesPatch',
  createPlaylist: '#/components/schemas/PlaylistInput',
  createPlaylistEntries: '#/components/schemas/PlaylistTitlesInput',
  updatePlaylistEntry: '#/components/schemas/PlaylistEntryPatch',
  updateSubtitlePreferences: '#/components/schemas/SubtitlePreferencesPatch',
  updateSubtitleSource: '#/components/schemas/SubtitleSourcePatch',
  createMediaSource: '#/components/schemas/MediaSourceInput',
  updateMediaSource: '#/components/schemas/MediaSourcePatch',
  createDownloader: '#/components/schemas/DownloaderInput',
  updateDownloader: '#/components/schemas/DownloaderPatch',
}

function sessionRequestSchema(operationId: string) {
  return sessionRequestSchemaByOperation[operationId]
}

function sessionSuccessResponse(operationId: string, created: boolean) {
  if (operationId === 'getApiReference') {
    return {
      description: 'Interactive Scalar API reference',
      headers: baseHeaders(),
      content: { 'text/html': { schema: { type: 'string' } } },
    }
  }
  const name = sessionResponseSchemaByOperation[operationId]
  if (!name) throw new Error(`Missing OpenAPI response schema for ${operationId}`)
  const ref = `#/components/schemas/${name}`
  if (operationId === 'createConnectorSyncJob') {
    return {
      ...success(ref),
      description: 'Connector sync job created',
      headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
    }
  }
  if (['getResourceServer', 'getServiceHealth', 'getOpenApiDocument'].includes(operationId)) {
    return publicSuccess(ref)
  }
  const response = success(ref)
  return created
    ? { ...response, headers: { ...response.headers, Location: { $ref: '#/components/headers/Location' } } }
    : response
}

function sessionPathParameter(operationId: string, name: string) {
  const catalog = catalogPathParameter(operationId, name)
  if (catalog) return catalog
  if (name === 'fileId' && /BookAnnotations?$/u.test(operationId)) return pathParameter(name, libraryFileId)
  if (name === 'trackId') return pathParameter(name, libraryFileId)
  if (name === 'discNumber' || name === 'trackNumber' || name === 'episodeNumber')
    return pathParameter(name, { type: 'integer', minimum: 1 })
  if (name === 'seasonNumber') return pathParameter(name, { type: 'integer', minimum: 0 })
  if (name === 'tmdbCollectionId') return pathParameter(name, { type: 'integer', minimum: 1 })
  if (operationId === 'updateSubtitleSource')
    return pathParameter(name, { type: 'string', enum: ['assrt', 'opensubtitles'] })
  if (operationId === 'replaceFilmMatch' && name === 'source')
    return pathParameter(name, { type: 'string', enum: [...FILM_MATCH_SOURCES] })
  if (operationId === 'replaceFilmMatch' && name === 'sourceId')
    return pathParameter(name, { type: 'string', minLength: 1, maxLength: 200 })
  if (
    name === 'id' &&
    [
      'getPerson',
      'listPersonCredits',
      'listSeriesSeasons',
      'listSeasonEpisodes',
      'getSeriesEpisode',
      'listMovieWatchLinks',
      'listSeriesWatchLinks',
      'getMovie',
      'getMovieExtras',
      'getSeriesSeason',
      'getSeries',
      'getSeriesExtras',
    ].includes(operationId)
  ) {
    return pathParameter(name, { type: 'integer', minimum: 1 })
  }
  return pathParameter(name, { type: 'string', minLength: 1 })
}

function sessionQueryParameters(operationId: string): object[] {
  const catalog = catalogQueryParameters(operationId)
  if (catalog) return catalog
  const language = queryParameter('language', { type: 'string', minLength: 2 })
  const page = queryParameter('page', { type: 'integer', minimum: 1, default: 1 })
  const byOperation: Record<string, object[]> = {
    listLibraryResources: [
      page,
      queryParameter('pageSize', { type: 'integer', minimum: 1, maximum: 100, default: 36 }),
      language,
      queryParameter('kind', {
        type: 'string',
        enum: ['all', 'movie', 'tv', 'music', 'book'],
        default: 'all',
      }),
      queryParameter('status', { type: 'string', enum: ['all', 'saved', 'unwatched', 'watched'], default: 'all' }),
      { ...queryParameter('onlyInLibrary', { type: 'boolean' }), description: 'Only titles held by this instance.' },
      {
        ...queryParameter('orderBy', { type: 'string', enum: [...LIBRARY_MARK_ORDERS] }),
        description: 'Sort by the time the mark was made, with library item ID as the tie-breaker.',
      },
    ],
    getLibraryBook: [queryParameter('include', { type: 'string', const: 'requests' })],
    listLibraryBooks: [
      ...pageParameters(40, 100),
      {
        ...queryParameter('author', { type: 'string', pattern: '^(?:OL[0-9]+A|douban-[1-9][0-9]{0,15})$' }),
        description: 'Only the books by this author, matched by the author id (never by name).',
      },
      queryParameter('format', { type: 'string', enum: [...BOOK_LIBRARY_FORMATS], default: 'all' }),
      {
        ...queryParameter('state', { type: 'string', enum: [...BOOK_READING_STATES] }),
        description: 'Only the books the caller is reading, has finished, or has not opened, in the chosen format.',
      },
      queryParameter('subject', { type: 'string', minLength: 1, maxLength: 200 }),
      queryParameter('orderBy', {
        type: 'string',
        enum: [...BOOK_LIBRARY_ORDERS],
        default: BOOK_LIBRARY_ORDER_BY.added,
      }),
    ],
    listLibraryStates: pageParameters(200, 500),
    listLibraryAlbums: [
      ...pageParameters(50, 100),
      queryParameter('genre', { type: 'string', minLength: 1, maxLength: 100 }),
      queryParameter('orderBy', {
        type: 'string',
        enum: [...MUSIC_LIBRARY_ALBUM_ORDERS],
        default: MUSIC_LIBRARY_ALBUM_ORDER_BY.added,
      }),
    ],
    listLibraryArtists: pageParameters(50, 100),
    listLibraryTracks: [
      ...pageParameters(100, 100),
      {
        ...queryParameter('genre', { type: 'string', minLength: 1, maxLength: 100 }),
        description: 'Only the songs of albums of this genre.',
      },
      {
        ...queryParameter('songKeys', { type: 'string' }),
        description: 'Only these songs: up to 100 AirMeta song keys (`airmeta:song:<id>`), comma-separated.',
      },
    ],
    listCalendarEntries: [
      queryParameter('from', { type: 'string', format: 'date' }, true),
      queryParameter('to', { type: 'string', format: 'date' }, true),
      language,
    ],
    getMusicPageState: [
      queryParameter('requestedKey', { type: 'string' }),
      queryParameter('artistKey', { type: 'string' }),
    ],
    listMusicProfiles: [
      {
        ...queryParameter('platform', { type: 'string', minLength: 1 }, true),
        description: 'A music service with public profiles, as listConnectorProviders reports it, such as netease.',
      },
      {
        ...queryParameter('q', { type: 'string', minLength: 1, maxLength: 200 }, true),
        description: 'A profile link, a numeric profile id, or a nickname to search.',
      },
    ],
    listCollections: pageParameters(DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
    listPlaylists: [
      ...pageParameters(DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
      {
        ...queryParameter('kind', { type: 'string', enum: [...PLAYLIST_KINDS], default: 'all' }),
        description: 'Only playlists holding audio (music) or only those holding none (video).',
      },
      {
        ...queryParameter('orderBy', { type: 'string', enum: [...PLAYLIST_ORDERS], default: 'updatedAt desc' }),
        description: 'Sort order, with playlist ID as the tie-breaker.',
      },
    ],
    listImportLists: pageParameters(DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
    listConnectorPlaylists: pageParameters(DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE),
    listFavoriteSongs: pageParameters(100, 500),
    listBookAnnotations: [
      page,
      queryParameter('pageSize', { type: 'integer', minimum: 1, maximum: MAX_PAGE_SIZE, default: MAX_PAGE_SIZE }),
    ],
    getCollection: [language],
    getTmdbCollection: [language],
    listMissingSubtitles: [page, queryParameter('pageSize', { type: 'integer', minimum: 1, maximum: 50, default: 20 })],
  }
  return byOperation[operationId] ?? []
}

function queryParameter(name: string, schema: Record<string, unknown>, required = false) {
  return { name, in: 'query', required, schema }
}

function pageParameters(pageSize: number, maxPageSize: number): Record<string, unknown>[] {
  return [
    queryParameter('page', { type: 'integer', minimum: 1, default: 1 }),
    queryParameter('pageSize', { type: 'integer', minimum: 1, maximum: maxPageSize, default: pageSize }),
  ]
}

const pageOfItems = {
  type: 'object',
  required: ['page', 'pageSize', 'totalItems', 'totalPages'],
  properties: {
    page: { type: 'integer', minimum: 1 },
    pageSize: { type: 'integer', minimum: 1 },
    totalItems: { type: 'integer', minimum: 0 },
    totalPages: { type: 'integer', minimum: 0 },
  },
}

function pagedSchema(item: string, extra: Record<string, unknown> = {}, required: string[] = []) {
  return {
    type: 'object',
    required: ['items', 'pagination', ...required],
    properties: { items: { type: 'array', items: { $ref: item } }, pagination: pageOfItems, ...extra },
  }
}

function torrentQueryParameters(): object[] {
  return [
    ...parameters,
    {
      ...queryParameter('q', { type: 'string', minLength: 1, maxLength: 300 }),
      description: 'Free text to search for. Only for a search that names no work by mediaKey, and then required.',
    },
    {
      ...queryParameter('mediaKey', { type: 'string', minLength: 1, maxLength: 300 }),
      description:
        "The work to search for. The server asks the indexers what the work's automatic search asks, and returns that plan in search.",
    },
    {
      ...queryParameter('season', { type: 'integer', minimum: 0, maximum: 999 }),
      description: 'The season to search for, for a series named by mediaKey. The first season when left out.',
    },
    queryParameter('target', { type: 'string', enum: ['music', 'ebook', 'audiobook'] }),
    queryParameter('view', { type: 'string', enum: ['compact', 'full'], default: 'compact' }),
    {
      ...queryParameter('protocol', { type: 'string', enum: ['cloudshare'] }),
      description:
        'Search the indexers for cloud-drive shares instead of torrents. Only for a film or series named by a tmdb mediaKey; a full share result carries its drive in provider and its page and extraction code in shareUrl and passcode. Answered with 503 share-indexers-not-configured when no enabled indexer serves shares.',
    },
    {
      ...queryParameter('snapshotId', { type: 'string', format: 'uuid' }),
      description:
        'Follow the returned pagination links. Required after page 1; binds pagination to the original owned query snapshot.',
    },
  ]
}

function paginationParameters(): object[] {
  return [
    queryParameter('page', { type: 'integer', minimum: 1, default: 1 }),
    queryParameter('pageSize', { type: 'integer', minimum: 1, maximum: 50, default: 50 }),
  ]
}

function createOperation(operationId: string, input: string, output: string) {
  return {
    operationId,
    summary: operationSummaries[operationId],
    description:
      'Supply downloaderId to create a remote task (Idempotency-Key required). Omit downloaderId to prepare a local download without creating a remote task. For kind=magnet open href through the system; for kind=file save the proxied attachment and let the system open it. File href values hide the original torrent site. Local metadata and file capabilities expire after five minutes; the magnet URI itself does not. A local response does not imply that a client started or finished. Local downloads are not included in the remote task list.',
    tags: ['downloads'],
    security: sessionSecurity,
    parameters: [
      ...parameters,
      {
        name: 'Idempotency-Key',
        in: 'header',
        required: false,
        description:
          'Required when downloaderId is supplied. Reuse only for the identical remote request. Omit for local preparation; local calls issue a fresh temporary capability.',
        schema: { type: 'string', minLength: 1, maxLength: 200 },
      },
    ],
    requestBody: { required: true, content: json({ $ref: input }) },
    responses: {
      '201': {
        ...success(output),
        description: 'Resource created',
        headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
      },
      ...errors,
    },
  }
}
function listOperation(operationId: string, schema: string) {
  return {
    operationId,
    summary: operationSummaries[operationId],
    tags: ['downloads'],
    security: sessionSecurity,
    parameters: [...parameters, { $ref: '#/components/parameters/Page' }, { $ref: '#/components/parameters/PageSize' }],
    responses: { '200': success(schema), ...errors },
  }
}
function getOperation(operationId: string, name: string, schema: string) {
  return {
    operationId,
    summary: operationSummaries[operationId],
    tags: ['downloads'],
    security: sessionSecurity,
    parameters: [...parameters, pathParameter(name)],
    responses: { '200': success(schema), ...errors },
  }
}
function managedDownloadOperation(operationId: string, successStatus: '200' | '204') {
  return {
    operationId,
    summary: operationId,
    tags: ['downloads'],
    security: sessionSecurity,
    parameters: [...parameters, pathParameter('downloadId')],
    responses: {
      [successStatus]:
        successStatus === '204'
          ? { description: 'Resource deleted', headers: headers() }
          : success('#/components/schemas/Download'),
      ...errors,
    },
  }
}
function managedSingletonPath(schema: 'DownloadSuspension' | 'DownloadCancellation', removable = true) {
  const path = {
    get: {
      operationId: `get${schema}`,
      summary: `Get ${schema}`,
      tags: ['downloads'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('downloadId')],
      responses: { '200': success(`#/components/schemas/${schema}`), ...errors },
    },
    put: {
      ...managedDownloadOperation(`create${schema}`, '200'),
      ...(schema === 'DownloadSuspension'
        ? {
            description:
              'Pauses a download its node runs: the node stops it and keeps what it downloaded. A download paused longer than the instance pause limit is canceled.',
          }
        : {}),
      responses: {
        '200': success(`#/components/schemas/${schema}`),
        '201': {
          ...success(`#/components/schemas/${schema}`),
          description: 'Resource created',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
      },
    },
  } as Record<string, object>
  if (removable) {
    path.delete = {
      ...managedDownloadOperation('deleteDownloadSuspension', '204'),
      description:
        'Resumes a paused download where it stopped. A hosted download waits in the cloud queue again, pinned to the node that holds its data.',
    }
  }
  return path
}
function doubanCoverPath() {
  return {
    get: {
      operationId: 'getDoubanBookCover',
      summary: 'Read a Douban Book cover, which Douban serves only to its own pages, through Airtrove',
      tags: ['catalog'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        { name: 'url', in: 'query', required: true, schema: { type: 'string', format: 'uri', maxLength: 300 } },
      ],
      responses: {
        '200': {
          description: 'The cover image',
          headers: headers(),
          content: { 'image/*': { schema: { type: 'string', format: 'binary' } } },
        },
        ...errors,
      },
    },
  }
}

type OpenApiOperation = {
  parameters?: object[]
  responses?: Record<string, { headers?: Record<string, unknown> } & Record<string, unknown>>
}

type OpenApiDocument = {
  paths: Record<string, Record<string, unknown>>
  components: { schemas: Record<string, unknown> }
}

export const BOUNDED_COLLECTIONS: Record<string, string> = {
  '/ingest-destinations': 'The enabled storages of the instance.',
  '/requests/{requestId}/attempts': 'What was tried for one request.',
  '/background-tasks': 'The background tasks are defined in code.',
  '/catalog/movies/{id}/watch-links': 'The watch providers of one film in one region.',
  '/catalog/series/{id}/watch-links': 'The watch providers of one series in one region.',
  '/catalog/series/{id}/seasons': 'The seasons of one series.',
  '/catalog/series/{id}/seasons/{seasonNumber}/episodes': 'The episodes of one season.',
  '/catalog/genres': 'The genres of one media type.',
  '/catalog/people': 'The best matches AirMeta returns for the query in one answer; this search is not paged.',
  '/catalog/people/{id}/credits': 'The credits of one person.',
  '/catalog/book-editions': 'The editions that carry one ISBN.',
  '/catalog/album-editions/{mediaKey}/discs': 'The discs of one album edition.',
  '/catalog/album-editions/{mediaKey}/discs/{discNumber}/tracks': 'The tracks of one disc.',
  '/catalog/artists': 'The best matches AirMeta returns for the query in one answer; this search is not paged.',
  '/catalog/songs': 'The best matches AirMeta returns for the query in one answer; this search is not paged.',
  '/charts': 'The charts are defined in code.',
  '/calendar-entries': 'The entries of a date range of at most the calendar maximum.',
  '/recent-library-titles': 'At most `limit` titles.',
  '/continue-watching': 'At most `limit` titles.',
  '/availability': 'One entry per requested media key, at most the query maximum.',
  '/connector-providers': 'The connector providers are defined in code.',
  '/connectors': 'One connector per provider for the caller.',
  '/music-profiles':
    'The best matches the music platform returns for the query in one answer; this search is not paged.',
  '/indexers': 'Configured by an administrator.',
  '/indexer-activity': 'One entry per indexer an administrator configured.',

  '/members': 'Created by an administrator, and within the edition limit.',
  '/media-sources': 'Configured by an administrator.',
  '/metadata-addons': 'The metadata add-ons are defined in code.',
  '/subtitle-sources': 'The subtitle sources are defined in code.',
  '/downloaders': 'Configured by an administrator.',
  '/downloader-order': 'The downloaders an administrator configured.',
  '/notification-channels': 'Configured by an administrator.',
  '/media-files/{fileId}/subtitles': 'The subtitles stored next to one video.',
  '/media-files/{fileId}/embedded-tracks': 'The audio and subtitle tracks inside one video.',
  '/storage-scan-files/{fileId}/candidates': 'The few titles one file may be.',
  '/downloads/{downloadId}/files': 'The files of one download.',
}

function withContractConventions<T extends OpenApiDocument>(document: T): T {
  for (const [path, item] of Object.entries(document.paths)) {
    const collection = !/\}$/.test(path)
    const post = item.post as OpenApiOperation | undefined
    if (collection && post?.responses) declareCreated(post.responses)
    if (collection) {
      declarePagination(document, path, item.get as OpenApiOperation | undefined)
      continue
    }
    if (!(item.put || item.patch)) continue
    for (const method of ['put', 'patch', 'delete'] as const) {
      const operation = item[method] as OpenApiOperation | undefined
      if (operation && !hasIfMatch(operation)) {
        operation.parameters = [...(operation.parameters ?? []), { $ref: '#/components/parameters/ConditionalIfMatch' }]
      }
    }
    const read = (item.get as OpenApiOperation | undefined)?.responses?.['200']
    if (read) read.headers = { ...read.headers, ETag: { $ref: '#/components/headers/ETag' } }
  }
  return document
}

const boundedPagination = {
  type: 'object',
  required: ['page', 'pageSize', 'totalItems', 'totalPages'],
  description: 'A bounded collection, returned whole as its one page.',
  properties: {
    page: { type: 'integer', const: 1 },
    pageSize: { type: 'integer', minimum: 0, description: 'The number of items, all on this page.' },
    totalItems: { type: 'integer', minimum: 0 },
    totalPages: { type: 'integer', minimum: 0, maximum: 1 },
  },
}

function declarePagination(document: OpenApiDocument, path: string, operation: OpenApiOperation | undefined) {
  const response = operation?.responses?.['200']
  const content = (response as { content?: Record<string, { schema?: { $ref?: string } }> } | undefined)?.content
  const schema = content?.['application/json']?.schema
  const name = schema?.$ref?.split('/').pop()
  const target = (name ? document.components.schemas[name] : schema) as
    | { properties?: Record<string, unknown>; required?: string[] }
    | undefined
  if (!target?.properties?.items) return
  const bound = BOUNDED_COLLECTIONS[path]
  if (bound && operation) {
    ;(operation as { description?: string }).description = [
      (operation as { description?: string }).description,
      `Bounded collection, returned whole: ${bound}`,
    ]
      .filter(Boolean)
      .join(' ')
    if (target.properties.pagination) return
    target.properties = { ...target.properties, pagination: boundedPagination }
    if (target.required?.includes('items')) target.required = [...target.required, 'pagination']
    return
  }
  if (response) response.headers = { ...response.headers, Link: { $ref: '#/components/headers/Link' } }
}

function declareCreated(responses: NonNullable<OpenApiOperation['responses']>) {
  const success = Object.keys(responses).find((status) => status.startsWith('2'))
  if (!success) return
  const response = responses[success]
  delete responses[success]
  responses['201'] = {
    ...response,
    headers: { ...response.headers, Location: { $ref: '#/components/headers/Location' } },
  }
}

function hasIfMatch(operation: OpenApiOperation) {
  return (operation.parameters ?? []).some((parameter) => {
    const value = parameter as { name?: string; $ref?: string }
    return value.name === 'If-Match' || value.$ref?.endsWith('/IfMatch') || value.$ref?.endsWith('/ConditionalIfMatch')
  })
}

function publicSuccess(schema: string) {
  return { description: 'Successful response', headers: baseHeaders(), content: json({ $ref: schema }) }
}
function problemResponse(description: string, challenge?: 'any' | 'node') {
  return {
    description,
    headers: {
      ...headers(),
      ...(challenge
        ? {
            'WWW-Authenticate': {
              $ref: `#/components/headers/${challenge === 'node' ? 'WwwAuthenticate' : 'Challenge'}`,
            },
          }
        : {}),
    },
    content: { 'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } } },
  }
}
function schemas() {
  const links = { type: 'object', additionalProperties: { type: 'string', format: 'uri' } }
  const pagination = {
    type: 'object',
    required: ['page', 'pageSize', 'totalItems', 'totalPages'],
    properties: {
      page: { type: 'integer' },
      pageSize: { type: 'integer' },
      totalItems: { type: 'integer' },
      totalPages: { type: 'integer' },
    },
  }
  const collection = (item: string) => ({
    type: 'object',
    required: ['items', 'pagination'],
    properties: { items: { type: 'array', items: { $ref: item } }, pagination },
  })
  const nullableString = { type: ['string', 'null'] }
  const memberInvitationState = {
    type: ['object', 'null'],
    additionalProperties: false,
    description: 'An invitation this member has not used yet; null when they joined or have none.',
    required: ['id', 'expiresAt'],
    properties: { id: { type: 'string' }, expiresAt: dateTime },
  }
  const hostedRefusal = {
    type: 'string',
    enum: ['account-required', 'quota-exhausted'],
    description: 'Why the cloud last refused to attach the hosted node; absent once it attaches.',
  }
  const hostedFailure = {
    type: 'string',
    enum: [...HOSTED_FAILURES],
    description:
      'Why provisioning the hosted node last failed, other than the cloud refusing it; absent once it attaches.',
  }
  const joiningNodeProperties = {
    nodePublicKey: { $ref: '#/components/schemas/NodePublicKey' },
    nodeName: { type: 'string', maxLength: 200 },
    agentVersion: { type: 'string', maxLength: 100 },
    agentCommit: { type: 'string', maxLength: 100 },
    platform: { type: 'string', maxLength: 100 },
  }
  const nullableInteger = { type: ['integer', 'null'], minimum: 0 }
  const connectionsProperty = {
    type: ['integer', 'null'],
    minimum: 0,
    description: 'How many peers or servers its node last reported it connected to; null before a node reports it.',
  }
  const seedersProperty = {
    type: ['integer', 'null'],
    minimum: 0,
    description: 'How many seeders of a torrent its node last reported; null for a web download or before a report.',
  }
  const failureCodeProperty = {
    type: ['string', 'null'],
    enum: [...DOWNLOAD_FAILURE_CODES, null],
    description:
      'Why its node failed it, beside the node’s own message in error; null when it did not fail on a node that names a reason.',
  }
  const adminDownloadTaskProperties = {
    id: { type: 'string' },
    status: {
      type: 'string',
      enum: [...DOWNLOAD_STATUSES],
    },
    stage: { type: ['string', 'null'], enum: ['downloading', 'uploading', null] },
    name: { type: 'string', description: 'The release name.' },
    resourceKey: { type: 'string' },
    downloaderId: { type: 'string' },
    downloaderName: { type: 'string' },
    requester: {
      type: 'object',
      additionalProperties: false,
      description: 'The requester of the request it fulfils, or else the user who started it.',
      required: ['id', 'name'],
      properties: { id: { type: 'string' }, name: { type: 'string' } },
    },
    request: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'title', 'year', 'imageUrl', 'seasonNumber', 'indexer', 'grade'],
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
            year: nullableString,
            imageUrl: nullableString,
            seasonNumber: { type: ['integer', 'null'] },
            indexer: {
              ...nullableString,
              description: 'The indexer the release was found through, then where it found it.',
            },
            grade: { ...nullableString, description: 'The release grade, such as 1080p WEB-DL.' },
          },
        },
        { type: 'null' },
      ],
    },
    work: {
      description:
        'The work it downloads, as the instance holds it: its catalog entry, else its request, else what the release search named.',
      oneOf: [{ $ref: '#/components/schemas/DownloadWork' }, { type: 'null' }],
    },
    infoHash: nullableString,
    totalBytes: nullableInteger,
    downloadedBytes: { type: 'integer', minimum: 0 },
    storageUploadedBytes: { type: 'integer', minimum: 0 },
    downloadBps: { type: 'integer', minimum: 0 },
    storageUploadBps: { type: 'integer', minimum: 0 },
    connections: connectionsProperty,
    seeders: seedersProperty,
    pausable: {
      type: 'boolean',
      description: 'Whether a pause can stop it now: it runs on its node. A paused one is resumed instead.',
    },
    error: nullableString,
    failureCode: failureCodeProperty,
    createdAt: dateTime,
    updatedAt: dateTime,
    completedAt: nullableDateTime,
  }
  const adminDownloadTaskRequired = Object.keys(adminDownloadTaskProperties)
  const calendarEntryProperties = {
    id: { type: 'string' },
    date: { type: 'string', format: 'date' },
    mediaKey: { type: 'string' },
    tmdbId: { type: 'integer', minimum: 1 },
    title: { type: 'string' },
    posterUrl: { type: ['string', 'null'], format: 'uri' },
    status: {
      type: 'string',
      enum: ['available', 'following', 'saved'],
      description:
        'available: the film or episode is in the library; following: a followed season, fetched once it airs; saved: the title is only saved.',
    },
  }
  const stringMapPatch = { type: ['object', 'null'], additionalProperties: { type: ['string', 'null'] } }
  const stringMap = { type: 'object', additionalProperties: { type: 'string' } }
  const health = {
    type: 'object',
    additionalProperties: false,
    required: ['status', 'message', 'checkedAt'],
    properties: {
      status: { type: 'string', enum: ['unknown', 'online', 'offline'] },
      message: nullableString,
      checkedAt: nullableDateTime,
    },
  }
  return {
    SearchResultLine: z.toJSONSchema(searchLineSchema, { target: 'draft-2020-12' }),
    BackgroundTaskCollection: z.toJSONSchema(backgroundTaskCollectionSchema, { target: 'draft-2020-12' }),
    BackgroundTaskRun: z.toJSONSchema(backgroundTaskRunSchema, { target: 'draft-2020-12' }),
    Pagination: pagination,
    Problem: {
      type: 'object',
      required: ['type', 'title', 'status', 'detail', 'instance'],
      properties: {
        type: { type: 'string', format: 'uri' },
        title: { type: 'string' },
        status: { type: 'integer' },
        detail: { type: 'string' },
        instance: { type: 'string' },
        errors: {
          type: 'array',
          items: {
            type: 'object',
            required: ['pointer', 'detail'],
            properties: {
              pointer: { type: 'string', pattern: '^#(?:/.*)?$' },
              detail: { type: 'string' },
            },
            additionalProperties: false,
          },
        },
      },
    },
    ResourceServerDiscovery: {
      type: 'object',
      additionalProperties: false,
      required: ['resource', 'openapi'],
      properties: { resource: { type: 'string', format: 'uri' }, openapi: { type: 'string', format: 'uri' } },
    },
    ServiceHealth: {
      type: 'object',
      additionalProperties: false,
      required: ['ok', 'name'],
      properties: { ok: { type: 'boolean', const: true }, name: { type: 'string', const: 'airtrove' } },
    },
    ...catalogSchemas(),
    OpenApiDocument: {
      type: 'object',
      description: 'An OpenAPI 3.1 document whose recursive shape is defined by the OpenAPI specification.',
      required: ['openapi', 'info', 'paths'],
      properties: {
        openapi: { type: 'string' },
        info: { type: 'object' },
        paths: { type: 'object' },
      },
      additionalProperties: true,
    },
    ScreenTitleSummary: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'kind',
        'title',
        'originalTitle',
        'overview',
        'posterUrl',
        'backdropUrl',
        'releaseYear',
        'rating',
        'genres',
      ],
      properties: {
        mediaKey: { type: 'string', pattern: '^tmdb:(movie|tv):[1-9][0-9]*$' },
        links,

        id: { type: 'integer', minimum: 1 },
        kind: { type: 'string', enum: ['movie', 'tv'] },
        title: { type: 'string' },
        originalTitle: { type: 'string' },
        logoUrl: { type: ['string', 'null'], format: 'uri' },
        overview: { type: 'string' },
        posterUrl: { type: ['string', 'null'], format: 'uri' },
        backdropUrl: { type: ['string', 'null'], format: 'uri' },
        releaseYear: nullableString,
        rating: { type: ['number', 'null'], minimum: 0, maximum: 10 },
        genres: { type: 'array', items: { type: 'string' } },
      },
    },
    MediaGenre: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name'],
      properties: { id: { type: 'integer', minimum: 1 }, name: { type: 'string' } },
    },
    MediaGenreResults: items('#/components/schemas/MediaGenre'),
    MediaPerson: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'name',
        'biography',
        'birthday',
        'deathday',
        'placeOfBirth',
        'knownForDepartment',
        'portraitUrl',
      ],
      properties: {
        links,

        id: { type: 'integer', minimum: 1 },
        name: { type: 'string' },
        biography: nullableString,
        birthday: nullableString,
        deathday: nullableString,
        placeOfBirth: nullableString,
        knownForDepartment: nullableString,
        portraitUrl: { type: ['string', 'null'], format: 'uri' },
        credits: {
          type: 'array',
          description: 'Included when include=credits is requested.',
          items: { $ref: '#/components/schemas/PersonCredit' },
        },
      },
    },
    MediaWatchLink: {
      type: 'object',
      additionalProperties: false,
      required: ['provider', 'href'],
      properties: { provider: { type: 'string' }, href: { type: 'string', format: 'uri' } },
    },
    MediaWatchLinkCollection: items('#/components/schemas/MediaWatchLink'),
    ScreenTitleDetails: {
      allOf: [
        { $ref: '#/components/schemas/ScreenTitleSummary' },
        {
          type: 'object',
          required: [
            'aliases',
            'englishTitle',
            'tagline',
            'status',
            'homepage',
            'runtime',
            'language',
            'country',
            'director',
            'directorId',
            'writers',
            'cast',
            'watch',
            'videos',
            'images',
            'logoUrl',
            'collection',
            'directorFilms',
            'recommendations',
            'similar',
            'seasons',
            'releaseInfo',
            'ids',
          ],
          properties: {
            aliases: { type: 'array', items: { type: 'string' } },
            englishTitle: nullableString,
            tagline: nullableString,
            status: nullableString,
            homepage: { type: ['string', 'null'], format: 'uri' },
            runtime: nullableString,
            language: nullableString,
            country: nullableString,
            director: nullableString,
            directorId: { type: ['integer', 'null'] },
            writers: { type: 'array', items: { type: 'string' } },
            cast: { type: 'array', items: { $ref: '#/components/schemas/MediaCredit' } },
            watch: { anyOf: [{ $ref: '#/components/schemas/MediaWatchInfo' }, { type: 'null' }] },
            videos: { type: 'array', items: { $ref: '#/components/schemas/MediaVideo' } },
            images: { type: 'array', items: { $ref: '#/components/schemas/MediaImage' } },
            logoUrl: { type: ['string', 'null'], format: 'uri' },
            extrasContext: {
              type: 'string',
              maxLength: 4000,
              description:
                'Compact JSON of the facts extras need, handed back as the context query when extras are requested.',
            },
            collection: { anyOf: [{ $ref: '#/components/schemas/MediaCollection' }, { type: 'null' }] },
            directorFilms: { type: 'array', items: { $ref: '#/components/schemas/ScreenTitleSummary' } },
            recommendations: { type: 'array', items: { $ref: '#/components/schemas/ScreenTitleSummary' } },
            similar: { type: 'array', items: { $ref: '#/components/schemas/ScreenTitleSummary' } },
            seasons: { type: 'array', items: { $ref: '#/components/schemas/SeriesSeasonSummary' } },
            releaseInfo: { anyOf: [{ $ref: '#/components/schemas/MediaReleaseInfo' }, { type: 'null' }] },
            ids: {
              type: 'object',
              required: ['tmdb', 'imdb', 'tvdb'],
              properties: { tmdb: { type: 'string' }, imdb: nullableString, tvdb: nullableString },
            },
            externalRatings: {
              type: 'array',
              description: 'Scores from other sites, present when OMDb or Bangumi is turned on.',
              items: {
                type: 'object',
                additionalProperties: false,
                required: ['source', 'value', 'url'],
                properties: {
                  source: { type: 'string', enum: ['imdb', 'rottenTomatoes', 'metacritic', 'bangumi'] },
                  value: { type: 'string' },
                  url: { type: ['string', 'null'], format: 'uri' },
                },
              },
            },
          },
        },
      ],
    },
    MediaCollection: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name', 'parts'],
      properties: {
        id: { type: 'integer' },
        name: { type: 'string' },
        parts: { type: 'array', items: { $ref: '#/components/schemas/ScreenTitleSummary' } },
      },
    },
    MediaCredit: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'name', 'role', 'portraitUrl'],
      properties: {
        id: { type: 'integer' },
        name: { type: 'string' },
        role: { type: 'string' },
        portraitUrl: { type: ['string', 'null'], format: 'uri' },
      },
    },
    MediaWatchInfo: {
      type: 'object',
      additionalProperties: false,
      required: ['region', 'link', 'groups'],
      properties: {
        region: { type: 'string', pattern: '^[A-Z]{2}$' },
        link: { type: 'string', format: 'uri' },
        groups: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['type', 'providers'],
            properties: {
              type: { type: 'string', enum: ['stream', 'free', 'ads', 'rent', 'buy'] },
              providers: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['id', 'name', 'logoUrl', 'url'],
                  properties: {
                    id: { type: 'integer' },
                    name: { type: 'string' },
                    logoUrl: { type: ['string', 'null'], format: 'uri' },
                    url: { type: ['string', 'null'], format: 'uri' },
                  },
                },
              },
            },
          },
        },
      },
    },
    MediaVideo: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'site', 'type', 'key', 'official', 'url'],
      properties: {
        name: { type: 'string' },
        site: { type: 'string' },
        type: { type: 'string' },
        key: { type: 'string' },
        official: { type: 'boolean' },
        url: { type: 'string', format: 'uri' },
      },
    },
    MediaImage: {
      type: 'object',
      additionalProperties: false,
      required: ['type', 'url', 'width', 'height'],
      properties: {
        type: { type: 'string', enum: ['backdrop', 'poster', 'logo'] },
        url: { type: 'string', format: 'uri' },
        width: { type: ['integer', 'null'] },
        height: { type: ['integer', 'null'] },
      },
    },
    MediaReleaseInfo: {
      type: 'object',
      additionalProperties: false,
      required: ['certification', 'releaseDate'],
      properties: { certification: nullableString, releaseDate: nullableString },
    },
    SeriesSeasonSummary: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'seasonNumber', 'title', 'overview', 'posterUrl', 'airDate', 'episodeCount', 'rating'],
      properties: {
        links,

        id: { type: 'integer' },
        seasonNumber: { type: 'integer', minimum: 0 },
        title: { type: 'string' },
        overview: { type: 'string' },
        posterUrl: { type: ['string', 'null'], format: 'uri' },
        airDate: nullableString,
        episodeCount: { type: ['integer', 'null'], minimum: 0 },
        rating: { type: ['number', 'null'] },
      },
    },
    SeriesSeason: {
      allOf: [
        { $ref: '#/components/schemas/SeriesSeasonSummary' },
        {
          type: 'object',
          required: ['seriesId', 'episodes'],
          properties: {
            links,

            seriesId: { type: 'integer', minimum: 1 },
            episodes: { type: 'array', items: { $ref: '#/components/schemas/SeriesEpisode' } },
          },
        },
      ],
    },
    SeriesEpisode: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'episodeNumber', 'title', 'overview', 'stillUrl', 'airDate', 'runtime', 'rating'],
      properties: {
        links,

        id: { type: 'integer' },
        episodeNumber: { type: 'integer', minimum: 0 },
        title: { type: 'string' },
        overview: { type: 'string' },
        stillUrl: { type: ['string', 'null'], format: 'uri' },
        airDate: nullableString,
        runtime: nullableString,
        rating: { type: ['number', 'null'] },
      },
    },
    BookMetadata: {
      type: 'object',
      additionalProperties: false,
      required: [
        'mediaKey',
        'title',
        'authors',
        'languages',
        'firstPublishYear',
        'coverUrl',
        'isbnCandidates',
        'editionKeys',
        'aliases',
      ],
      properties: {
        links,
        held: { type: 'boolean' },
        isbnCount: { type: 'integer', minimum: 0 },
        degraded: { type: 'boolean' },
        degradedSources: {
          type: 'array',
          items: { type: 'string' },
          description:
            'The sources whose read failed, found nothing or was out of date; `openlibrary` means the title and authors may be out of date.',
        },
        requestedId: { type: 'string' },
        authorIds: { type: 'array', items: { type: 'string' } },

        mediaKey: { type: 'string', minLength: 1 },
        title: { type: 'string' },
        authors: { type: 'array', items: { type: 'string' } },
        languages: { type: 'array', items: { type: 'string' } },
        firstPublishYear: { type: ['integer', 'null'] },
        coverUrl: { type: ['string', 'null'], format: 'uri-reference' },
        isbnCandidates: { type: 'array', items: { type: 'string' } },
        editionKeys: { type: 'array', items: { type: 'string' } },
        aliases: { type: 'array', items: { type: 'string' } },
        authorRefs: {
          type: 'array',
          description:
            'The authors in `authors` order, each with their author page id (null when the source gives none).',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['name', 'id'],
            properties: {
              name: { type: 'string' },
              id: { type: ['string', 'null'], pattern: '^(?:OL[0-9]+A|douban-[1-9][0-9]{0,15})$' },
            },
          },
        },
        description: nullableString,
        covers: { type: 'array', items: { $ref: '#/components/schemas/BookCover' } },
        workKey: nullableString,
        editionKey: nullableString,
        editions: { type: 'array', items: { $ref: '#/components/schemas/BookEditionSummary' } },
        originalTitle: nullableString,
        rating: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['source', 'value', 'scale', 'votes', 'url'],
              properties: {
                source: { type: 'string', enum: ['doubanbook', 'googlebooks'] },
                value: { type: 'number', minimum: 0 },
                scale: { type: 'number', enum: [5, 10] },
                votes: { type: 'integer', minimum: 0 },
                url: { type: ['string', 'null'], format: 'uri' },
              },
            },
            { type: 'null' },
          ],
        },
        pageCount: { type: ['integer', 'null'], minimum: 1 },
        publisher: nullableString,
        translators: { type: 'array', items: { type: 'string' } },
        series: nullableString,
      },
    },
    BookCover: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'size', 'url'],
      properties: {
        source: { type: 'string', enum: ['openlibrary', 'doubanbook', 'googlebooks'] },
        size: { type: 'string', enum: ['small', 'medium', 'large'] },
        url: { type: 'string', format: 'uri' },
      },
    },
    BookEditionSummary: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaKey', 'openLibraryId', 'title', 'publishYear', 'languages', 'isbnCandidates'],
      properties: {
        links,

        mediaKey: { type: 'string' },
        openLibraryId: { type: 'string' },
        title: nullableString,
        publishYear: { type: ['integer', 'null'] },
        languages: { type: 'array', items: { type: 'string' } },
        isbnCandidates: { type: 'array', items: { type: 'string' } },
      },
    },
    BookPage: collection('#/components/schemas/BookSummary'),
    BookDiscover: {
      type: 'object',
      required: ['shelves', 'library'],
      properties: {
        shelves: {
          type: 'object',
          additionalProperties: { type: 'array', items: { $ref: '#/components/schemas/BookSummary' } },
        },
        library: { type: 'array', items: { $ref: '#/components/schemas/LibraryBook' } },
      },
    },
    MusicCatalogSummary: {
      type: 'object',
      required: ['mediaKey', 'resourceType', 'title', 'artists', 'coverArt'],
      properties: {
        mediaKey: {
          type: 'string',
          description: "`airmeta:album:<id>`, `airmeta:song:<id>` or an edition's `musicbrainz:release:<mbid>`.",
        },
        resourceType: { type: 'string', enum: ['album', 'edition', 'song'] },
        title: { type: 'string' },
        artist: nullableString,
        artists: { type: 'array', items: { $ref: '#/components/schemas/MusicArtistCredit' } },
        coverArt: {
          type: 'object',
          required: ['frontUrl', 'frontThumbnailUrl', 'backUrl', 'backThumbnailUrl'],
          properties: {
            frontUrl: nullableString,
            frontThumbnailUrl: nullableString,
            backUrl: nullableString,
            backThumbnailUrl: nullableString,
          },
        },
        albumId: { type: 'string', description: 'The AirMeta album id.' },
        releaseMediaKey: { type: 'string' },
        albumTitle: nullableString,
        firstReleaseDate: nullableString,
        releaseYear: nullableString,
        releaseDate: nullableString,
        country: nullableString,
        primaryType: nullableString,
        releaseStatuses: { type: 'array', items: { type: 'string' } },
        secondaryTypes: { type: 'array', items: { type: 'string' } },
        disambiguation: nullableString,
        durationMs: { type: ['integer', 'null'], minimum: 0 },
        isrcs: { type: 'array', items: { type: 'string' } },
        scoreLabel: nullableString,
      },
    },
    LibraryResourceStateInput: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['saved', 'watched'], default: 'saved' },
        language: { type: 'string', minLength: 2 },
        readingPreview: {
          type: 'object',
          required: ['title', 'coverUrl'],
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 500 },
            coverUrl: { type: ['string', 'null'], maxLength: 2048 },
          },
        },
      },
    },
    LibraryState: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaKey', 'id', 'kind', 'savedAt', 'watchedAt', 'updatedAt'],
      properties: {
        mediaKey: { type: 'string' },
        id: { type: ['integer', 'null'] },
        kind: { type: 'string', enum: ['movie', 'tv', 'music', 'book'] },
        savedAt: nullableDateTime,
        watchedAt: nullableDateTime,
        updatedAt: dateTime,
        readingCard: { $ref: '#/components/schemas/ReadingCard' },
        heldBook: { $ref: '#/components/schemas/LibraryBook' },
      },
    },
    ReadingCard: {
      oneOf: [
        {
          type: 'object',
          required: ['kind', 'title', 'coverUrl', 'authors', 'firstPublishYear'],
          properties: {
            kind: { const: 'book' },
            title: { type: 'string' },
            coverUrl: nullableString,
            authors: { type: 'array', items: { type: 'string' } },
            authorRefs: {
              type: 'array',
              items: {
                type: 'object',
                required: ['id', 'name'],
                properties: { id: nullableString, name: { type: 'string' } },
              },
            },
            firstPublishYear: { type: ['integer', 'null'] },
          },
        },
      ],
    },
    LibraryStatePage: pagedSchema('#/components/schemas/LibraryState'),
    CalendarEntry: {
      oneOf: [
        { $ref: '#/components/schemas/CalendarReleaseEntry' },
        { $ref: '#/components/schemas/CalendarEpisodeEntry' },
      ],
      discriminator: {
        propertyName: 'type',
        mapping: {
          release: '#/components/schemas/CalendarReleaseEntry',
          episode: '#/components/schemas/CalendarEpisodeEntry',
        },
      },
    },
    CalendarReleaseEntry: {
      type: 'object',
      additionalProperties: false,
      description: 'A film release in the default region: theatrical, digital, or physical.',
      required: ['id', 'type', 'date', 'kind', 'mediaKey', 'tmdbId', 'title', 'posterUrl', 'status', 'release'],
      properties: {
        ...calendarEntryProperties,
        type: { type: 'string', const: 'release' },
        kind: { type: 'string', const: 'movie' },
        release: { type: 'string', enum: ['theatrical', 'digital', 'physical'] },
      },
    },
    CalendarEpisodeEntry: {
      type: 'object',
      additionalProperties: false,
      description: 'An episode of a series or an animated series airing on the date.',
      required: [
        'id',
        'type',
        'date',
        'kind',
        'mediaKey',
        'tmdbId',
        'title',
        'posterUrl',
        'status',
        'seasonNumber',
        'episodeNumber',
        'episodeTitle',
        'seasonFinale',
        'airTime',
      ],
      properties: {
        ...calendarEntryProperties,
        type: { type: 'string', const: 'episode' },
        kind: { type: 'string', enum: ['series', 'animation'] },
        seasonNumber: { type: 'integer', minimum: 1 },
        episodeNumber: { type: 'integer', minimum: 1 },
        episodeTitle: { type: ['string', 'null'] },
        seasonFinale: { type: 'boolean' },
        airTime: {
          type: ['string', 'null'],
          format: 'date-time',
          description: 'When the episode first airs, from TVmaze; null when the time is unknown.',
        },
      },
    },
    CalendarEntryCollection: {
      ...items('#/components/schemas/CalendarEntry'),
      description: `Entries ordered by date, then title. The range covers at most ${CALENDAR_MAX_RANGE_DAYS} days, so the collection is not paginated.`,
    },
    LibraryMedia: {
      description:
        "A work on the member's Saved: a film or series with its TMDB card, or an album or a book with its own.",
      allOf: [
        {
          anyOf: [
            { $ref: '#/components/schemas/ScreenTitleSummary' },
            {
              type: 'object',
              required: ['kind', 'title', 'creators', 'coverUrl', 'releaseYear'],
              properties: {
                kind: { type: 'string', enum: ['music', 'book'] },
                title: { type: 'string' },
                creators: { type: 'array', items: { type: 'string' } },
                coverUrl: { type: ['string', 'null'] },
                releaseYear: { type: ['string', 'null'] },
              },
            },
          ],
        },
        {
          type: 'object',
          required: ['mediaKey', 'libraryItemId', 'savedAt', 'watchedAt', 'updatedAt', 'held'],
          properties: {
            mediaKey: { type: 'string' },
            libraryItemId: { type: 'string' },
            savedAt: nullableDateTime,
            watchedAt: nullableDateTime,
            updatedAt: dateTime,
            held: { type: 'boolean', description: 'The library holds the work.' },
          },
        },
      ],
    },
    LibraryPage: collection('#/components/schemas/LibraryMedia'),
    MusicCollection: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'kind',
        'provider',
        'externalId',
        'title',
        'description',
        'coverUrl',
        'ownerName',
        'trackCount',
        'libraryAddedAt',
        'remoteUpdatedAt',
        'lastSyncedAt',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        id: { type: 'string' },
        kind: { const: 'playlist' },
        provider: { type: 'string' },
        externalId: { type: 'string' },
        title: { type: 'string' },
        description: nullableString,
        coverUrl: { type: ['string', 'null'], format: 'uri' },
        ownerName: nullableString,
        trackCount: { type: 'integer', minimum: 0 },
        libraryAddedAt: nullableDateTime,
        remoteUpdatedAt: nullableDateTime,
        lastSyncedAt: nullableDateTime,
        createdAt: dateTime,
        updatedAt: dateTime,
      },
    },
    MusicLibraryRelease: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'provider',
        'externalId',
        'title',
        'artists',
        'releaseDate',
        'releaseType',
        'providerReleaseType',
        'coverUrl',
        'discNumber',
        'trackNumber',
      ],
      properties: {
        id: { type: 'string' },
        provider: { type: 'string' },
        externalId: { type: 'string' },
        title: { type: 'string' },
        artists: { type: 'array', items: { type: 'string' } },
        releaseDate: nullableString,
        releaseType: {
          type: 'string',
          enum: ['album', 'single', 'ep', 'compilation', 'soundtrack', 'live', 'broadcast', 'other', 'unknown'],
        },
        providerReleaseType: nullableString,
        coverUrl: { type: ['string', 'null'], format: 'uri' },
        discNumber: { type: ['integer', 'null'], minimum: 1 },
        trackNumber: { type: ['integer', 'null'], minimum: 1 },
      },
    },
    ConnectorPlaylistPage: pagedSchema('#/components/schemas/MusicCollection'),
    FavoriteTrackMutation: {
      type: 'object',
      additionalProperties: false,
      required: ['track'],
      properties: {
        track: {
          type: 'object',
          required: [
            'provider',
            'externalId',
            'mediaKey',
            'title',
            'artists',
            'release',
            'coverUrl',
            'durationMs',
            'isrcs',
          ],
          properties: {
            provider: { type: 'string' },
            externalId: { type: 'string' },
            mediaKey: { type: 'string' },
            title: { type: 'string' },
            artists: { type: 'array', items: { type: 'string' } },
            release: { anyOf: [{ $ref: '#/components/schemas/MusicLibraryRelease' }, { type: 'null' }] },
            coverUrl: { type: ['string', 'null'], format: 'uri' },
            durationMs: { type: ['integer', 'null'] },
            isrcs: { type: 'array', items: { type: 'string' } },
          },
        },
      },
    },
    ConnectorProvider: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'authModes', 'capabilities'],
      properties: {
        kind: { type: 'string' },
        authModes: { type: 'array', items: { type: 'string' } },
        capabilities: {
          type: 'array',
          items: { type: 'string', enum: ['library.import', 'music.playlists.read'] },
        },
      },
    },
    ConnectorProviderCollection: items('#/components/schemas/ConnectorProvider'),
    Connector: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'kind',
        'displayName',
        'avatarUrl',
        'externalAccountId',
        'authModes',
        'capabilities',
        'status',
        'enabled',
        'lastSyncedAt',
        'lastError',
        'lastResult',
        'requestPolicy',
        'imported',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        id: { type: 'string' },
        kind: { type: 'string' },
        displayName: { type: 'string' },
        avatarUrl: { type: ['string', 'null'], format: 'uri' },
        externalAccountId: { type: 'string' },
        authModes: { type: 'array', items: { type: 'string' } },
        capabilities: { type: 'array', items: { type: 'string' } },
        status: { type: 'string', enum: ['connected', 'reauth_required', 'error'] },
        enabled: { type: 'boolean' },
        lastSyncedAt: nullableDateTime,
        lastError: nullableString,
        lastResult: { anyOf: [{ $ref: '#/components/schemas/ConnectorSyncResult' }, { type: 'null' }] },
        requestPolicy: {
          description: 'Film connectors only: whether newly added titles are only saved or also requested.',
          anyOf: [{ type: 'string', enum: [...IMPORT_POLICIES] }, { type: 'null' }],
        },
        imported: {
          description: 'Film connectors in a listing: how many of their titles are wanted and watched.',
          anyOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['saved', 'watched'],
              properties: { saved: { type: 'integer', minimum: 0 }, watched: { type: 'integer', minimum: 0 } },
            },
            { type: 'null' },
          ],
        },
        createdAt: dateTime,
        updatedAt: dateTime,
      },
    },
    ConnectorSyncResult: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['capability', 'scanned', 'imported', 'saved', 'watched', 'unmatched', 'pending'],
          properties: {
            capability: { type: 'string', const: 'library.import' },
            scanned: { type: 'integer' },
            imported: { type: 'integer' },
            saved: { type: 'integer' },
            watched: { type: 'integer' },
            unmatched: { type: 'integer' },
            pending: {
              type: 'integer',
              description: 'Films AirMeta is still matching; the account is read again within the hour.',
            },
            remaining: {
              type: 'integer',
              description: 'Titles left for the next part of the sync, which follows right after.',
            },
            requested: { type: 'integer' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['capability', 'playlists', 'selectedPlaylists', 'tracks'],
          properties: {
            capability: { type: 'string', const: 'music.playlists.read' },
            playlists: { type: 'integer' },
            selectedPlaylists: { type: 'integer' },
            tracks: { type: 'integer' },
          },
        },
      ],
    },
    ConnectorCollection: items('#/components/schemas/Connector'),
    ConnectorInput: {
      description:
        "Creates or replaces the member's connector of this kind. Douban takes a profile id; a music service with public profiles takes the profileId of one of its listMusicProfiles results, with no sign-in.",
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'profileId'],
          properties: {
            kind: { type: 'string', const: 'douban' },
            profileId: { type: 'string', minLength: 1 },
            enabled: { type: 'boolean', default: true },
            requestPolicy: { type: 'string', enum: [...IMPORT_POLICIES] },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'profileId'],
          properties: {
            kind: {
              type: 'string',
              minLength: 1,
              not: { const: 'douban' },
              description: 'The music service, such as netease.',
            },
            profileId: { type: 'string', minLength: 1, maxLength: 200 },
          },
        },
      ],
    },
    MusicProfile: {
      type: 'object',
      additionalProperties: false,
      required: ['platform', 'profileId', 'displayName', 'avatarUrl'],
      properties: {
        platform: { type: 'string' },
        profileId: { type: 'string' },
        displayName: { type: 'string' },
        avatarUrl: { type: ['string', 'null'], format: 'uri' },
      },
    },
    MusicProfileCollection: items('#/components/schemas/MusicProfile'),
    ConnectorPatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        enabled: { type: 'boolean' },
        requestPolicy: {
          type: 'string',
          enum: [...IMPORT_POLICIES],
          description: 'Film connectors only (Douban, Trakt).',
        },
      },
    },
    TraktLogin: {
      type: 'object',
      additionalProperties: false,
      description:
        'A Trakt sign-in with the OAuth device flow: enter userCode at verificationUrl, then read this resource every interval seconds until it is connected.',
      required: ['id', 'status', 'userCode', 'verificationUrl', 'interval', 'expiresAt', 'connector'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: ['pending', 'connected', 'expired', 'denied'] },
        userCode: { type: 'string' },
        verificationUrl: { type: 'string', format: 'uri' },
        interval: { type: 'integer', minimum: 1 },
        expiresAt: dateTime,
        connector: { anyOf: [{ $ref: '#/components/schemas/Connector' }, { type: 'null' }] },
      },
    },
    ImportList: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'provider',
        'url',
        'title',
        'frequency',
        'policy',
        'itemCount',
        'inLibraryCount',
        'lastSyncedAt',
        'lastError',
        'lastResult',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        id: { type: 'string', format: 'uuid' },
        provider: { type: 'string', enum: [...IMPORT_LIST_PROVIDERS] },
        url: { type: 'string', format: 'uri' },
        title: { type: 'string' },
        frequency: { type: 'string', enum: [...IMPORT_LIST_FREQUENCIES] },
        policy: { type: 'string', enum: [...IMPORT_POLICIES] },
        itemCount: { type: 'integer', minimum: 0 },
        inLibraryCount: { type: 'integer', minimum: 0 },
        lastSyncedAt: nullableDateTime,
        lastError: nullableString,
        lastResult: {
          anyOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['scanned', 'added', 'requested', 'unmatched', 'pending'],
              properties: {
                scanned: { type: 'integer' },
                added: { type: 'integer' },
                requested: { type: 'integer' },
                unmatched: { type: 'integer' },
                pending: {
                  type: 'integer',
                  description: 'Films AirMeta is still matching; the list is synced again within the hour.',
                },
                remaining: {
                  type: 'integer',
                  description: 'Titles left for the next part of the sync, which follows right after.',
                },
              },
            },
            { type: 'null' },
          ],
        },
        createdAt: dateTime,
        updatedAt: dateTime,
      },
    },
    ImportListCollection: collection('#/components/schemas/ImportList'),
    ImportListInput: {
      type: 'object',
      additionalProperties: false,
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          format: 'uri',
          description: 'A public Letterboxd, TMDB or MDBList list. IMDb lists are imported through MDBList.',
        },
        frequency: { type: 'string', enum: [...IMPORT_LIST_FREQUENCIES], default: 'daily' },
        policy: { type: 'string', enum: [...IMPORT_POLICIES], default: 'save' },
      },
    },
    ImportListPatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        frequency: { type: 'string', enum: [...IMPORT_LIST_FREQUENCIES] },
        policy: { type: 'string', enum: [...IMPORT_POLICIES] },
      },
    },
    ConnectorSyncJobInput: {
      type: 'object',
      additionalProperties: false,
      required: ['connectorId'],
      properties: { connectorId: { type: 'string', minLength: 1 } },
    },
    FilmMatchRef: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'sourceId'],
      properties: {
        source: { type: 'string', enum: [...FILM_MATCH_SOURCES] },
        sourceId: { type: 'string', minLength: 1, maxLength: 200 },
      },
    },
    FilmMatchCorrection: {
      type: 'object',
      additionalProperties: false,
      required: ['source', 'sourceId', 'mediaKey'],
      properties: {
        source: { type: 'string', enum: [...FILM_MATCH_SOURCES] },
        sourceId: { type: 'string', minLength: 1, maxLength: 200 },
        mediaKey: {
          anyOf: [{ type: 'string', pattern: '^tmdb:(?:movie|tv):[1-9][0-9]*$' }, { type: 'null' }],
        },
      },
    },
    FilmMatchInput: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaKey'],
      properties: {
        mediaKey: {
          anyOf: [{ type: 'string', pattern: '^tmdb:(?:movie|tv):[1-9][0-9]*$' }, { type: 'null' }],
        },
      },
    },
    ConnectorSyncJob: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'connectorId', 'status', 'result', 'error', 'createdAt', 'startedAt', 'completedAt'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        connectorId: { type: 'string', minLength: 1 },
        status: { type: 'string', enum: ['queued', 'running', 'completed', 'failed'] },
        result: { anyOf: [{ $ref: '#/components/schemas/ConnectorSyncResult' }, { type: 'null' }] },
        error: nullableString,
        createdAt: dateTime,
        startedAt: nullableDateTime,
        completedAt: nullableDateTime,
      },
    },
    ConnectorSyncJobEnvelope: { $ref: '#/components/schemas/ConnectorSyncJob' },
    ImportListSync: {
      type: 'object',
      additionalProperties: false,
      description: 'One sync of a followed list, queued as a subscription check.',
      required: ['id', 'importListId', 'status', 'error', 'createdAt', 'startedAt', 'completedAt'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        importListId: { type: 'string', minLength: 1 },
        status: { type: 'string', enum: ['queued', 'running', 'completed', 'failed'] },
        error: nullableString,
        createdAt: dateTime,
        startedAt: nullableDateTime,
        completedAt: nullableDateTime,
      },
    },
    PlaylistSelectionInput: {
      type: 'object',
      additionalProperties: false,
      required: ['selectedPlaylistIds'],
      properties: {
        selectedPlaylistIds: {
          type: 'array',
          maxItems: 1000,
          uniqueItems: true,
          items: { type: 'string', format: 'uuid' },
        },
      },
    },
    PlaylistSelection: {
      type: 'object',
      additionalProperties: false,
      required: ['selectedPlaylistIds', 'links'],
      properties: {
        selectedPlaylistIds: { type: 'array', items: { type: 'string', format: 'uuid' } },
        links: { type: 'object', additionalProperties: { type: 'string', format: 'uri' } },
      },
    },
    TorrentQuality: {
      type: 'object',
      additionalProperties: false,
      required: ['resolution', 'source', 'codec', 'hdr', 'audio', 'tier', 'warnings'],
      properties: {
        resolution: { type: 'string', enum: ['2160p', '1080p', '720p', '480p', '360p', 'other'] },
        source: { type: 'string' },
        codec: nullableString,
        hdr: nullableString,
        audio: nullableString,
        tier: { type: 'string', enum: ['excellent', 'good', 'watchable', 'poor', 'unknown'] },
        warnings: {
          type: 'array',
          items: { type: 'string', enum: ['lowQualitySource', 'screenerSource'] },
        },
      },
    },
    TorrentAvailability: {
      type: 'object',
      additionalProperties: false,
      required: ['tier'],
      properties: { tier: { type: 'string', enum: ['direct', 'high', 'medium', 'low', 'none', 'unknown'] } },
    },
    Torrent: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title', 'size', 'publishDate', 'quality', 'availability', 'links'],
      properties: torrentProperties(nullableDateTime),
    },
    TorrentResourceRef: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'title',
        'size',
        'publishDate',
        'quality',
        'availability',
        'links',
        'resourceRef',
        'resourceRefExpiresAt',
      ],
      properties: {
        ...torrentProperties(nullableDateTime),
        resourceRef: { type: 'string', pattern: '^torrent-ref:v1:' },
        resourceRefExpiresAt: dateTime,
      },
    },
    TorrentFull: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'title',
        'indexer',
        'size',
        'publishDate',
        'quality',
        'availability',
        'links',
        'downloadTarget',
        'fileName',
        'seeders',
        'leechers',
        'files',
        'sourceType',
        'infoUrl',
        'categories',
        'categoryIds',
        'indexerFlags',
        'imdbId',
        'tmdbId',
        'tvdbId',
      ],
      properties: {
        ...torrentProperties(nullableDateTime),
        indexer: { type: 'string', description: 'The indexer the release was found through, by its name here.' },
        origin: {
          type: ['object', 'null'],
          required: ['name', 'url'],
          properties: {
            name: { type: 'string' },
            url: { type: ['string', 'null'], format: 'uri' },
          },
          description:
            'Where the indexer found the release, such as a tracker or a channel, with its page when known; null when the indexer is itself the place.',
        },
        downloadTarget: { type: ['string', 'null'], enum: ['music', 'ebook', 'audiobook', null] },
        fileName: nullableString,
        seeders: { type: ['integer', 'null'], minimum: 0 },
        leechers: { type: ['integer', 'null'], minimum: 0 },
        files: { type: ['integer', 'null'], minimum: 0 },
        sourceType: {
          type: 'string',
          enum: ['http', 'magnet', 'torrent_url', 'share', 'usenet'],
          description: 'usenet marks a Usenet release, which is listed but cannot be downloaded.',
        },
        provider: {
          type: 'string',
          description: "The cloud drive a share release lives on, by its indexer's identifier for it; only on a share.",
        },
        providerName: {
          type: ['string', 'null'],
          description: "The drive's name as its indexer gives it, or null when it gives none; only on a share.",
        },
        grabs: {
          type: ['integer', 'null'],
          minimum: 0,
          description: 'How many times the release was taken from its indexer; only on a Usenet release.',
        },
        group: { type: ['string', 'null'], description: 'The newsgroup it was posted to; only on a Usenet release.' },
        poster: { type: ['string', 'null'], description: 'Who posted it; only on a Usenet release.' },
        shareUrl: {
          type: 'string',
          format: 'uri',
          description: "The share's page on its drive; only on a share, in an administrator's full search result.",
        },
        passcode: {
          type: ['string', 'null'],
          description: "The share's extraction code, or null when it has none; only on a share, beside shareUrl.",
        },
        infoUrl: { type: ['string', 'null'], format: 'uri' },
        categories: { type: 'array', items: { type: 'string' } },
        categoryIds: { type: 'array', items: { type: 'integer' } },
        indexerFlags: { type: 'array', items: { type: 'string' } },
        imdbId: { type: ['integer', 'null'] },
        tmdbId: { type: ['integer', 'null'] },
        tvdbId: { type: ['integer', 'null'] },
        track: { type: 'string', description: 'The song the release holds, when its indexer lists one song.' },
        durationMs: { type: 'integer', minimum: 1, description: 'How long the song is, when its indexer says.' },
      },
    },
    TorrentCollection: {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'pagination'],
      properties: {
        failedSources: {
          type: 'array',
          items: { type: 'string' },
          description: 'The indexers and sources that failed while others answered. Absent when none failed.',
        },
        search: {
          type: 'object',
          additionalProperties: false,
          required: ['queries', 'target'],
          description:
            'What a search for a work asked the indexers, and the subject its results are judged against. Absent for a free-text search.',
          properties: {
            queries: { type: 'array', items: { type: 'string' } },
            target: { type: 'object', additionalProperties: true },
          },
        },
        items: {
          type: 'array',
          items: torrentItemSchema(),
        },
        pagination: {
          ...pagination,
          required: [...pagination.required, 'snapshotId', 'expiresAt'],
          properties: { ...pagination.properties, snapshotId: { type: 'string', format: 'uuid' }, expiresAt: dateTime },
        },
      },
    },
    ReleaseSearchEvent: {
      description:
        'One line of a streamed search by hand. progress carries the releases one indexer page added and the sources that failed since the last line; done ends a search that ran; problem ends one that failed.',
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'items', 'failedSources', 'completed', 'total'],
          properties: {
            type: { const: 'progress' },
            items: { type: 'array', items: { $ref: '#/components/schemas/TorrentFull' } },
            failedSources: { type: 'array', items: { type: 'string' } },
            completed: { type: 'integer', minimum: 0, description: 'Indexers that have answered every page.' },
            total: { type: 'integer', minimum: 0, description: 'Indexers asked.' },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'snapshotId', 'expiresAt'],
          properties: {
            type: { const: 'done' },
            search: {
              type: 'object',
              additionalProperties: false,
              required: ['queries', 'target'],
              properties: {
                queries: { type: 'array', items: { type: 'string' } },
                target: { type: 'object', additionalProperties: true },
              },
            },
            snapshotId: { type: 'string', format: 'uuid' },
            expiresAt: dateTime,
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['type', 'status', 'problemType', 'title', 'detail'],
          properties: {
            type: { const: 'problem' },
            status: { type: 'integer' },
            problemType: { type: 'string', description: 'The problem type name, as in a problem response.' },
            title: { type: 'string' },
            detail: { type: 'string' },
          },
        },
      ],
    },
    AppRuntimeConfig: {
      type: 'object',
      additionalProperties: false,
      required: ['tmdb'],
      properties: {
        tmdb: {
          type: 'object',
          additionalProperties: false,
          required: ['connection', 'proxyAvailable', 'configured', 'language'],
          properties: {
            connection: { type: 'string', enum: ['proxy', 'direct'] },
            proxyAvailable: { type: 'boolean' },
            configured: { type: 'boolean' },
            language: { type: 'string' },
          },
        },
      },
    },
    MetadataAddon: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'enabled', 'requiresKey', 'connection', 'keyHint', 'updatedAt'],
      properties: {
        id: { type: 'string', enum: METADATA_ADDON_IDS },
        enabled: { type: 'boolean' },
        requiresKey: { type: 'boolean' },
        takesKey: { type: 'boolean' },
        switchable: { type: 'boolean' },
        available: { type: 'boolean' },
        servedByAirMeta: { type: 'boolean' },
        connection: { type: ['string', 'null'], enum: ['proxy', 'direct', null] },
        keyHint: { ...nullableString, description: "The stored key's last four characters." },
        updatedAt: nullableDateTime,
      },
    },
    MetadataAddonCollection: items('#/components/schemas/MetadataAddon'),
    MetadataAddonPatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        enabled: { type: 'boolean' },
        apiKey: { type: 'string', description: 'A new key; an empty string removes the stored one.' },
      },
    },
    MetadataSample: {
      type: 'object',
      required: ['ok', 'provider', 'latencyMs'],
      description: 'A provider sample, a pending chart refresh, or a message describing a failed read.',
      properties: {
        ok: { type: 'boolean' },
        provider: { type: 'string', enum: METADATA_SAMPLE_PROVIDERS },
        latencyMs: { type: 'integer' },
        message: { type: 'string' },
        pending: { type: 'boolean', const: true },
        title: { type: 'string' },
        subtitle: nullableString,
        imageUrl: { type: ['string', 'null'], format: 'uri' },
        attributionUrl: { type: 'string', format: 'uri' },
        imageShape: { type: 'string', enum: ['poster', 'square', 'logo'] },
        connection: { type: ['string', 'null'], enum: ['proxy', 'direct', null] },
        language: nullableString,
      },
    },
    MetadataPreferences: {
      type: 'object',
      additionalProperties: false,
      required: ['language', 'localizedArtwork', 'refreshInterval', 'lastRefreshedAt', 'refreshRequestedAt'],
      properties: {
        language: {
          type: ['string', 'null'],
          enum: ['zh-CN', 'en-US', 'original', null],
          description:
            "The instance's default. A member's own choice comes first; with neither, titles follow the member's interface language.",
        },
        localizedArtwork: { type: 'boolean' },
        refreshInterval: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
        lastRefreshedAt: nullableDateTime,
        refreshRequestedAt: nullableDateTime,
      },
    },
    MetadataPreferencesPatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        language: { type: ['string', 'null'], enum: ['zh-CN', 'en-US', 'original', null] },
        localizedArtwork: { type: 'boolean' },
        refreshInterval: { type: 'string', enum: ['daily', 'weekly', 'monthly'] },
      },
    },
    Health: health,
    SubtitlePreferences: {
      type: 'object',
      additionalProperties: false,
      required: [
        'primaryLanguage',
        'fallbackLanguage',
        'extraLanguage',
        'preferBilingual',
        'embeddedCounts',
        'retryInterval',
        'retryDays',
        'autoSync',
        'translation',
      ],
      properties: {
        primaryLanguage: { type: 'string', enum: ['zh-Hans', 'zh-Hant'] },
        fallbackLanguage: { type: ['string', 'null'], enum: ['zh-Hans', 'zh-Hant', null] },
        extraLanguage: { type: ['string', 'null'], enum: ['en', null] },
        preferBilingual: { type: 'boolean' },
        embeddedCounts: {
          type: 'boolean',
          description: 'A Chinese subtitle muxed into the video, as its release name says, counts as found.',
        },
        retryInterval: { type: 'string', enum: ['daily', 'weekly'] },
        retryDays: { type: 'integer', enum: [7, 30, 90, 0], description: '0 keeps looking for good.' },
        autoSync: { type: 'boolean' },
        translation: {
          type: 'object',
          additionalProperties: false,
          required: ['enabled', 'baseUrl', 'model', 'keyHint'],
          properties: {
            enabled: { type: 'boolean' },
            baseUrl: { ...nullableString, description: 'An OpenAI-compatible API, such as https://api.openai.com/v1.' },
            model: { type: 'string' },
            keyHint: { ...nullableString, description: "The stored key's last four characters." },
          },
        },
      },
    },
    SubtitlePreferencesPatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        primaryLanguage: { type: 'string', enum: ['zh-Hans', 'zh-Hant'] },
        fallbackLanguage: { type: ['string', 'null'], enum: ['zh-Hans', 'zh-Hant', null] },
        extraLanguage: { type: ['string', 'null'], enum: ['en', null] },
        preferBilingual: { type: 'boolean' },
        embeddedCounts: { type: 'boolean' },
        retryInterval: { type: 'string', enum: ['daily', 'weekly'] },
        retryDays: { type: 'integer', enum: [7, 30, 90, 0] },
        autoSync: { type: 'boolean' },
        translation: {
          type: 'object',
          additionalProperties: false,
          properties: {
            enabled: { type: 'boolean' },
            baseUrl: nullableString,
            model: { type: 'string' },
            apiKey: { type: 'string', description: 'A new key; an empty string removes the stored one.' },
          },
        },
      },
    },
    SubtitleSource: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'enabled', 'configured', 'username', 'status', 'message', 'resetAt', 'foundThisWeek'],
      properties: {
        id: { type: 'string', enum: ['assrt', 'opensubtitles'] },
        enabled: { type: 'boolean' },
        configured: { type: 'boolean' },
        username: nullableString,
        status: { type: ['string', 'null'], enum: ['ok', 'quota', 'error', null] },
        message: nullableString,
        resetAt: nullableDateTime,
        foundThisWeek: { type: 'integer', minimum: 0 },
      },
    },
    SubtitleSourceCollection: items('#/components/schemas/SubtitleSource'),
    SubtitleSourcePatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        enabled: { type: 'boolean' },
        apiKey: { type: 'string', description: 'assrt.net: the API token. OpenSubtitles: the API key.' },
        username: { type: 'string', description: 'OpenSubtitles only.' },
        password: { type: 'string', description: 'OpenSubtitles only.' },
      },
    },
    SubtitleMissingItem: {
      type: 'object',
      additionalProperties: false,
      required: [
        'mediaFileId',
        'mediaType',
        'tmdbId',
        'title',
        'seasonNumber',
        'episodeNumber',
        'posterUrl',
        'machineTranslated',
        'nextSearchAt',
      ],
      properties: {
        mediaFileId: { type: 'string' },
        mediaType: { type: 'string', enum: ['movie', 'series'] },
        tmdbId: { type: 'integer' },
        title: nullableString,
        seasonNumber: { type: ['integer', 'null'] },
        episodeNumber: { type: ['integer', 'null'] },
        posterUrl: { type: ['string', 'null'], format: 'uri' },
        machineTranslated: { type: 'boolean' },
        nextSearchAt: { ...nullableDateTime, description: 'Null once Airtrove stopped looking.' },
      },
    },
    SubtitleMissingPage: {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'pagination'],
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/SubtitleMissingItem' } },
        pagination,
      },
    },
    SubtitleCoverage: {
      type: 'object',
      additionalProperties: false,
      required: ['total', 'withChinese', 'external', 'embedded', 'missing', 'missingSample'],
      properties: {
        total: { type: 'integer', minimum: 0 },
        withChinese: { type: 'integer', minimum: 0 },
        external: { type: 'integer', minimum: 0 },
        embedded: { type: 'integer', minimum: 0 },
        missing: { type: 'integer', minimum: 0 },
        missingSample: { type: 'array', items: { $ref: '#/components/schemas/SubtitleMissingItem' } },
      },
    },
    Indexer: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'description',
        'kind',
        'endpoint',
        'enabled',
        'builtIn',
        'healthStatus',
        'healthMessage',
        'healthCheckedAt',
        'serves',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        id: { type: 'string' },
        description: nullableString,
        kind: { type: 'string', enum: [...INDEXER_KINDS] },
        endpoint: { type: 'string', format: 'uri' },
        enabled: { type: 'boolean' },
        builtIn: { type: 'boolean', deprecated: true, description: 'Always false. Kept for compatibility.' },
        healthStatus: { type: 'string', enum: ['unknown', 'online', 'offline'] },
        healthMessage: nullableString,
        healthCheckedAt: nullableDateTime,
        priority: { type: 'integer', minimum: 1 },
        serves: {
          type: ['array', 'null'],
          items: { type: 'string', enum: [...INDEXER_SERVED_KINDS] },
          description:
            'The media kinds the indexer serves, from its capabilities, which searches are routed by; null when they could not be read.',
        },
        createdAt: dateTime,
        updatedAt: dateTime,
        credentials: stringMap,
        options: stringMap,
      },
    },
    IndexerActivityCollection: items('#/components/schemas/IndexerActivity'),
    IndexerActivity: {
      type: 'object',
      additionalProperties: false,
      description: "An indexer's health probes of the last day and its fulfilment searches of the last week.",
      required: ['indexerId', 'checks', 'averageLatencyMs', 'failingSince', 'requestsFoundThisWeek', 'averageResults'],
      properties: {
        indexerId: { type: 'string' },
        checks: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['checkedAt', 'ok', 'latencyMs', 'message'],
            properties: {
              checkedAt: dateTime,
              ok: { type: 'boolean' },
              latencyMs: { type: 'integer' },
              message: nullableString,
            },
          },
        },
        averageLatencyMs: { type: ['integer', 'null'] },
        failingSince: nullableDateTime,
        requestsFoundThisWeek: { type: 'integer' },
        averageResults: { type: ['number', 'null'] },
      },
    },
    FulfilmentRules: {
      type: 'object',
      additionalProperties: false,
      description: "How a request's release is chosen, one paragraph per media kind (Indexing → Rules).",
      required: ['automation', 'video', 'music', 'book'],
      properties: {
        automation: {
          type: 'object',
          additionalProperties: false,
          required: ['retryEvery', 'upgrade', 'upgradeCeiling'],
          properties: {
            retryEvery: { type: 'string', enum: [...RETRY_INTERVALS] },
            upgrade: { type: 'boolean' },
            upgradeCeiling: {
              type: 'object',
              additionalProperties: false,
              required: ['video', 'music', 'ebook', 'audiobook'],
              properties: {
                video: { type: 'string', enum: [...VIDEO_TIERS] },
                music: { type: 'string', enum: [...MUSIC_FORMATS] },
                ebook: { type: 'string', enum: [...EBOOK_FORMATS] },
                audiobook: { type: 'string', enum: [...AUDIOBOOK_FORMATS] },
              },
            },
          },
        },
        video: {
          type: 'object',
          additionalProperties: false,
          required: [
            'tiers',
            'preferBrowserPlayable',
            'minSeeders',
            'maxSizeGb',
            'audio',
            'subtitles',
            'excludedWords',
          ],
          properties: {
            tiers: { type: 'array', minItems: 1, items: { type: ['string', 'null'], enum: [...VIDEO_TIERS, null] } },
            preferBrowserPlayable: { type: 'boolean' },
            minSeeders: { type: 'integer', minimum: 0 },
            maxSizeGb: { type: ['number', 'null'] },
            audio: { type: 'string', enum: [...AUDIO_PREFERENCES] },
            subtitles: { type: 'string', enum: [...SUBTITLE_PREFERENCES] },
            excludedWords: { type: 'array', items: { type: 'string' } },
          },
        },
        music: {
          type: 'object',
          additionalProperties: false,
          required: ['formats', 'minSeeders'],
          properties: {
            formats: {
              type: 'array',
              minItems: 1,
              items: { type: ['string', 'null'], enum: [...MUSIC_FORMATS, null] },
            },
            minSeeders: { type: 'integer', minimum: 0 },
          },
        },
        book: {
          type: 'object',
          additionalProperties: false,
          required: ['ebookFormats', 'audiobookFormat'],
          properties: {
            ebookFormats: {
              type: 'array',
              minItems: 1,
              items: { type: ['string', 'null'], enum: [...EBOOK_FORMATS, null] },
            },
            audiobookFormat: { type: 'string', enum: [...AUDIOBOOK_FORMATS] },
          },
        },
      },
    },
    RequestPolicy: {
      type: 'object',
      additionalProperties: false,
      required: ['userId', 'autoApprove'],
      properties: { userId: { type: 'string' }, autoApprove: { type: 'boolean' } },
    },
    RequestPolicyInput: {
      type: 'object',
      additionalProperties: false,
      required: ['autoApprove'],
      properties: { autoApprove: { type: 'boolean' } },
    },
    WeeklyQuotas: {
      type: 'object',
      additionalProperties: false,
      description: 'Requests of each kind a member may make in seven days; null means no limit.',
      required: ['movie', 'tv', 'music', 'book'],
      properties: Object.fromEntries(
        ['movie', 'tv', 'music', 'book'].map((kind) => [
          kind,
          { type: ['integer', 'null'], minimum: 0, maximum: MAX_WEEKLY_QUOTA },
        ]),
      ),
    },
    MemberWatching: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['kind', 'tmdbId', 'title', 'seasonNumber', 'episodeNumber', 'imageUrl'],
      properties: {
        kind: { type: 'string', enum: ['movie', 'episode'] },
        tmdbId: { type: 'integer' },
        title: { type: 'string' },
        seasonNumber: { type: ['integer', 'null'] },
        episodeNumber: { type: ['integer', 'null'] },
        imageUrl: nullableString,
      },
    },
    MemberSummary: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'name',
        'email',
        'role',
        'mustChangePassword',
        'autoApprove',
        'weeklyQuotas',
        'lastActiveAt',
        'watching',
        'monthRequests',
        'invitation',
      ],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        email: { type: 'string' },
        role: { type: 'string', enum: ['admin', 'user'] },
        mustChangePassword: { type: 'boolean' },
        autoApprove: { type: 'boolean' },
        weeklyQuotas: { $ref: '#/components/schemas/WeeklyQuotas' },
        lastActiveAt: { ...dateTime, type: ['string', 'null'] },
        watching: { $ref: '#/components/schemas/MemberWatching' },
        monthRequests: { type: 'integer', minimum: 0 },
        invitation: memberInvitationState,
      },
    },
    MemberCollection: items('#/components/schemas/MemberSummary'),
    MemberInvitationInput: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'email'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 100 },
        email: { type: 'string', format: 'email', maxLength: 254 },
      },
    },
    MemberInvitation: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'memberId', 'email', 'expiresAt', 'link', 'mailed'],
      properties: {
        id: { type: 'string' },
        memberId: { type: 'string' },
        email: { type: 'string' },
        expiresAt: dateTime,
        link: {
          type: 'string',
          description:
            'The link mailed to the address, so it can also be passed on by hand. It works once, for seven days.',
        },
        mailed: { type: 'boolean', description: 'Whether this instance has a mail sender and mailed the link.' },
      },
    },
    MemberDetail: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'name',
        'email',
        'role',
        'mustChangePassword',
        'autoApprove',
        'weeklyQuotas',
        'lastActiveAt',
        'watching',
        'monthRequests',
        'invitation',
        'monthWatched',
        'recentRequests',
        'devices',
      ],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        email: { type: 'string' },
        role: { type: 'string', enum: ['admin', 'user'] },
        mustChangePassword: { type: 'boolean' },
        autoApprove: { type: 'boolean' },
        weeklyQuotas: { $ref: '#/components/schemas/WeeklyQuotas' },
        lastActiveAt: { ...dateTime, type: ['string', 'null'] },
        watching: { $ref: '#/components/schemas/MemberWatching' },
        monthRequests: { type: 'integer', minimum: 0 },
        invitation: memberInvitationState,
        monthWatched: { type: 'integer', minimum: 0 },
        recentRequests: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'mediaKey', 'title', 'imageUrl'],
            properties: {
              id: { type: 'string' },
              mediaKey: { type: 'string' },
              title: { type: 'string' },
              imageUrl: nullableString,
            },
          },
        },
        devices: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['kind', 'lastSeenAt'],
            properties: {
              kind: { type: 'string', enum: ['browser', 'app'] },
              userAgent: nullableString,
              client: { type: 'string' },
              device: { type: 'string' },
              lastSeenAt: dateTime,
            },
          },
        },
      },
    },
    CollectionSummary: {
      type: 'object',
      additionalProperties: false,
      description: 'A collection (a Jellyfin BoxSet), which Jellyfin clients list too.',
      required: ['id', 'name', 'source', 'tmdbCollectionId', 'itemCount', 'posterUrl', 'posters'],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        source: {
          type: 'string',
          enum: ['tmdb', 'smart', 'manual'],
          description: 'A TMDB film series, a smart collection the system keeps, or one made in a Jellyfin client.',
        },
        tmdbCollectionId: { type: ['integer', 'null'], minimum: 1 },
        itemCount: { type: 'integer', minimum: 1, description: 'How many of its titles the drive holds.' },
        posterUrl: { type: ['string', 'null'], format: 'uri' },
        posters: {
          type: 'array',
          maxItems: 4,
          items: { type: 'string', format: 'uri' },
          description: 'The posters of its first four titles.',
        },
      },
    },
    CollectionCollection: collection('#/components/schemas/CollectionSummary'),
    CollectionDetails: {
      type: 'object',
      additionalProperties: false,
      description: 'A collection with every part in order and what the library holds of it.',
      required: ['id', 'name', 'source', 'tmdbCollectionId', 'overview', 'posterUrl', 'backdropUrl', 'parts'],
      properties: {
        id: {
          type: ['string', 'null'],
          description: "The Jellyfin BoxSet's id; null for a TMDB series the library holds fewer than two parts of.",
        },
        name: { type: 'string' },
        source: { type: 'string', enum: ['tmdb', 'smart', 'manual'] },
        tmdbCollectionId: { type: ['integer', 'null'], minimum: 1 },
        overview: { type: ['string', 'null'] },
        posterUrl: { type: ['string', 'null'], format: 'uri' },
        backdropUrl: { type: ['string', 'null'], format: 'uri' },
        parts: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['media', 'releaseDate', 'state'],
            properties: {
              media: { $ref: '#/components/schemas/ScreenTitleSummary' },
              releaseDate: { type: ['string', 'null'], format: 'date' },
              state: {
                type: 'string',
                enum: ['library', 'missing', 'unreleased'],
                description: 'In the library; missing, so it can be got; or not released yet.',
              },
            },
          },
        },
      },
    },
    PlaylistSummary: {
      type: 'object',
      additionalProperties: false,
      description: 'A personal playlist, shared with every Jellyfin client.',
      required: ['id', 'name', 'media', 'videoCount', 'audioCount', 'covers', 'createdAt', 'updatedAt'],
      properties: playlistSummaryProperties(),
    },
    PlaylistCollection: collection('#/components/schemas/PlaylistSummary'),
    LibraryAlbum: {
      type: 'object',
      additionalProperties: false,
      description: 'An album the drive holds, named by AirMeta.',
      required: [
        'mediaKey',
        'title',
        'artist',
        'artistKey',
        'releaseYear',
        'coverUrl',
        'genres',
        'trackCount',
        'listedTrackCount',
        'durationMs',
        'formats',
        'addedAt',
      ],
      properties: {
        mediaKey: { type: 'string', pattern: '^airmeta:album:' },
        title: { type: 'string' },
        artist: { type: ['string', 'null'] },
        artistKey: { type: ['string', 'null'], pattern: '^airmeta:artist:' },
        releaseYear: { type: ['string', 'null'] },
        coverUrl: { type: ['string', 'null'], format: 'uri' },
        genres: { type: 'array', items: { type: 'string' } },
        trackCount: { type: 'integer', minimum: 0 },
        listedTrackCount: { type: 'integer', minimum: 0 },
        durationMs: { type: 'integer', minimum: 0 },
        formats: { type: 'array', items: { type: 'string' } },
        addedAt: { type: 'string', format: 'date-time' },
      },
    },
    LibraryAlbumPage: pagedSchema(
      '#/components/schemas/LibraryAlbum',
      {
        genres: {
          type: 'array',
          items: { type: 'string' },
          description: 'The genres of every album the drive holds, for a genre filter.',
        },
      },
      ['genres'],
    ),
    LibraryArtist: {
      type: 'object',
      additionalProperties: false,
      description: 'An artist with albums in the drive.',
      required: ['artistKey', 'name', 'albumCount', 'trackCount', 'coverUrl'],
      properties: {
        artistKey: { type: ['string', 'null'], pattern: '^airmeta:artist:' },
        name: { type: 'string' },
        albumCount: { type: 'integer', minimum: 1 },
        trackCount: { type: 'integer', minimum: 0 },
        coverUrl: { type: ['string', 'null'], format: 'uri' },
      },
    },
    LibraryArtistPage: pagedSchema('#/components/schemas/LibraryArtist'),
    LibraryTrack: {
      type: 'object',
      additionalProperties: false,
      description: 'A song the drive holds, played in the browser through its stream address.',
      oneOf: [
        { properties: { albumKey: { type: 'string' }, albumTitle: { type: 'string' } } },
        { properties: { albumKey: { type: 'null' }, songKey: { type: 'string' } } },
      ],
      required: [
        'id',
        'albumKey',
        'albumTitle',
        'artist',
        'artistKey',
        'coverUrl',
        'discNumber',
        'trackNumber',
        'title',
        'songKey',
        'durationMs',
        'format',
        'bitDepth',
        'sampleRateHz',
        'sizeBytes',
        'addedAt',
        'streamUrl',
      ],
      properties: {
        id: libraryFileId,
        albumKey: {
          type: ['string', 'null'],
          pattern: '^airmeta:album:',
          description: 'Null for a standalone recording, which does not count towards any album.',
        },
        albumTitle: {
          type: ['string', 'null'],
          description: 'The album title, or the original album tag if present on a standalone recording.',
        },
        artist: { type: ['string', 'null'] },
        artistKey: { type: ['string', 'null'] },
        coverUrl: { type: ['string', 'null'], format: 'uri' },
        discNumber: { type: 'integer', minimum: 0 },
        trackNumber: { type: ['integer', 'null'], minimum: 0 },
        title: { type: 'string' },
        songKey: { type: ['string', 'null'] },
        durationMs: { type: ['integer', 'null'], minimum: 0 },
        format: { type: 'string', examples: ['flac', 'mp3'] },
        bitDepth: {
          type: ['integer', 'null'],
          minimum: 1,
          description: "A lossless file's bit depth, when its release names it.",
          examples: [16, 24],
        },
        sampleRateHz: {
          type: ['integer', 'null'],
          minimum: 1,
          description: "A lossless file's sample rate in hertz, when its release names it.",
          examples: [44100, 96000],
        },
        sizeBytes: { type: 'integer', minimum: 0 },
        addedAt: { type: 'string', format: 'date-time' },
        streamUrl: { type: 'string', format: 'uri' },
      },
    },
    LibraryTrackPage: pagedSchema('#/components/schemas/LibraryTrack'),
    BookProgress: {
      type: 'object',
      additionalProperties: false,
      description: 'Where the member is in one format of a book; reading and listening are kept apart.',
      required: ['format', 'fileId', 'location', 'fraction', 'chapter', 'updatedAt'],
      properties: {
        format: { type: 'string', enum: ['ebook', 'audiobook'] },
        fileId: libraryFileId,
        location: {
          type: 'string',
          description: 'Ebook: an EPUB CFI, or `page:<n>` in a PDF. Audiobook: the second in the file.',
        },
        fraction: { type: 'number', minimum: 0, maximum: 1 },
        chapter: nullableString,
        updatedAt: { type: 'string', format: 'date-time' },
      },
    },
    BookProgressInput: {
      type: 'object',
      additionalProperties: false,
      required: ['fileId', 'location', 'fraction'],
      properties: {
        fileId: libraryFileId,
        location: { type: 'string', minLength: 1, maxLength: 2000 },
        fraction: { type: 'number', minimum: 0, maximum: 1 },
        chapter: { type: ['string', 'null'], maxLength: 300 },
      },
    },
    LibraryBook: {
      type: 'object',
      additionalProperties: false,
      description: 'A book the drive holds, named by AirMeta, with the formats it is held in.',
      required: [
        'mediaKey',
        'title',
        'authors',
        'firstPublishYear',
        'coverUrl',
        'subjects',
        'formats',
        'progress',
        'addedAt',
      ],
      properties: {
        mediaKey: { type: 'string', pattern: '^airmeta:book:' },
        title: { type: 'string' },
        authorIds: { type: 'array', items: { type: 'string' } },
        authorRefs: { type: 'array', items: { type: 'object' } },
        authors: { type: 'array', items: { type: 'string' } },
        firstPublishYear: { type: ['integer', 'null'] },
        coverUrl: { type: ['string', 'null'], format: 'uri' },
        subjects: { type: 'array', items: { type: 'string' } },
        formats: { type: 'array', items: { type: 'string', enum: ['ebook', 'audiobook'] } },
        progress: { type: 'array', items: { $ref: '#/components/schemas/BookProgress' } },
        addedAt: { type: 'string', format: 'date-time' },
      },
    },
    LibraryBookPage: pagedSchema('#/components/schemas/LibraryBook', {
      follow: {
        description: "With author: the caller's follow of the author.",
        anyOf: [{ $ref: '#/components/schemas/Subscription' }, { type: 'null' }],
      },
      subjects: {
        type: 'array',
        items: { type: 'string' },
        description: 'Without author: the subjects of every book the drive holds, for a subject filter.',
      },
      formatCounts: {
        type: 'object',
        description: 'Without author: how many books the drive holds in each format.',
        required: ['all', 'ebook', 'audiobook'],
        properties: {
          all: { type: 'integer', minimum: 0 },
          ebook: { type: 'integer', minimum: 0 },
          audiobook: { type: 'integer', minimum: 0 },
        },
      },
    }),
    BookAnnotation: {
      type: 'object',
      additionalProperties: false,
      description: 'A passage you marked in an ebook file, with the note you wrote on it. Only you see it.',
      required: ['id', 'fileId', 'location', 'quote', 'color', 'note', 'chapter', 'createdAt', 'updatedAt'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        fileId: libraryFileId,
        location: { type: 'string', description: 'An EPUB CFI range, or `page:<n>` in a PDF.' },
        quote: { type: 'string', description: 'The words marked, as they read in the book.' },
        color: { type: 'string', enum: ['yellow', 'green', 'blue', 'pink', 'purple'] },
        note: nullableString,
        chapter: nullableString,
        createdAt: { type: 'string', format: 'date-time' },
        updatedAt: { type: 'string', format: 'date-time' },
      },
    },
    BookAnnotationCollection: collection('#/components/schemas/BookAnnotation'),
    BookAnnotationInput: {
      type: 'object',
      additionalProperties: false,
      required: ['location', 'quote', 'color'],
      properties: {
        location: { type: 'string', minLength: 1, maxLength: 2000 },
        quote: { type: 'string', minLength: 1, maxLength: 5000 },
        color: { type: 'string', enum: ['yellow', 'green', 'blue', 'pink', 'purple'] },
        note: { type: ['string', 'null'], maxLength: 5000 },
        chapter: { type: ['string', 'null'], maxLength: 300 },
      },
    },
    BookAnnotationPatch: {
      type: 'object',
      additionalProperties: false,
      description: 'A null note takes the note off.',
      properties: {
        color: { type: 'string', enum: ['yellow', 'green', 'blue', 'pink', 'purple'] },
        note: { type: ['string', 'null'], maxLength: 5000 },
      },
    },
    LibraryBookFile: {
      type: 'object',
      additionalProperties: false,
      description: 'An ebook file to read or download, or one part of an audiobook.',
      required: [
        'id',
        'format',
        'fileFormat',
        'partNumber',
        'title',
        'fileName',
        'sizeBytes',
        'contentUrl',
        'downloadUrl',
      ],
      properties: {
        id: libraryFileId,
        format: { type: 'string', enum: ['ebook', 'audiobook'] },
        fileFormat: { type: 'string', examples: ['epub', 'pdf', 'm4b', 'mp3'] },
        partNumber: { type: ['integer', 'null'], minimum: 0 },
        title: { type: 'string' },
        fileName: { type: 'string' },
        sizeBytes: { type: 'integer', minimum: 0 },
        contentUrl: { type: 'string', format: 'uri' },
        downloadUrl: { type: 'string', format: 'uri' },
      },
    },
    LibraryBookResponse: {
      anyOf: [
        { $ref: '#/components/schemas/LibraryBookDetails' },
        {
          type: 'object',
          required: ['requests'],
          properties: {
            book: { $ref: '#/components/schemas/LibraryBook' },
            files: { type: 'array', items: { $ref: '#/components/schemas/LibraryBookFile' } },
            requests: { type: 'array', items: { $ref: '#/components/schemas/Request' } },
          },
        },
      ],
    },
    LibraryBookDetails: {
      type: 'object',
      additionalProperties: false,
      description: 'A held book with its ebook files first and its audiobook parts in order.',
      required: ['book', 'files'],
      properties: {
        book: { $ref: '#/components/schemas/LibraryBook' },
        files: { type: 'array', items: { $ref: '#/components/schemas/LibraryBookFile' } },
      },
    },
    MusicPageState: {
      type: 'object',
      additionalProperties: false,
      required: ['request', 'follow', 'tracks', 'heldAlbum', 'artistAlbums', 'savedAlbumKeys', 'favoriteKeys'],
      properties: {
        request: { anyOf: [{ $ref: '#/components/schemas/Request' }, { type: 'null' }] },
        follow: {
          description: "An artist: the caller's follow of the artist.",
          anyOf: [{ $ref: '#/components/schemas/Subscription' }, { type: 'null' }],
        },
        tracks: { type: 'array', items: { $ref: '#/components/schemas/LibraryTrack' } },
        heldAlbum: { anyOf: [{ $ref: '#/components/schemas/LibraryAlbum' }, { type: 'null' }] },
        artistAlbums: { type: 'array', items: { $ref: '#/components/schemas/LibraryAlbum' } },
        savedAlbumKeys: { type: 'array', items: { type: 'string' } },
        favoriteKeys: { type: 'array', items: { type: 'string' } },
      },
    },
    TrackLyrics: {
      type: 'object',
      additionalProperties: false,
      description:
        "A song's lyrics: from a sidecar .lrc beside its file, from its tags, or from AirMeta by its AirMeta song. Synced lyrics are LRC; plain lyrics are text.",
      required: ['source', 'synced', 'text'],
      properties: {
        source: { type: 'string', enum: ['sidecar', 'tags', 'netease', 'qqmusic', 'kugou', 'kuwo', 'lrclib'] },
        synced: { type: 'boolean' },
        text: { type: 'string', minLength: 1 },
        translation: { type: 'string', minLength: 1 },
      },
    },
    LibraryAlbumDetails: {
      type: 'object',
      additionalProperties: false,
      description: 'An album the drive holds with its tracks in disc and track order.',
      required: ['album', 'tracks'],
      properties: {
        album: { $ref: '#/components/schemas/LibraryAlbum' },
        tracks: { type: 'array', items: { $ref: '#/components/schemas/LibraryTrack' } },
      },
    },
    PlaylistEntry: {
      description: 'One place in a playlist: a film or episode, a song, or an item the catalog cannot describe.',
      oneOf: [
        { $ref: '#/components/schemas/PlaylistVideoEntry' },
        { $ref: '#/components/schemas/PlaylistTrackEntry' },
        { $ref: '#/components/schemas/PlaylistOtherEntry' },
      ],
    },
    PlaylistVideoEntry: {
      type: 'object',
      additionalProperties: false,
      required: [
        'entryId',
        'kind',
        'tmdbId',
        'seasonNumber',
        'episodeNumber',
        'title',
        'episodeTitle',
        'releaseYear',
        'overview',
        'rating',
        'posterUrl',
        'backdropUrl',
        'durationSeconds',
      ],
      properties: {
        entryId: { type: 'string', description: 'The entry itself (a Jellyfin PlaylistItemId).' },
        kind: { type: 'string', enum: ['movie', 'episode'] },
        tmdbId: {
          type: 'integer',
          minimum: 1,
          description: "The film's, or the series' for an episode.",
        },
        seasonNumber: { type: ['integer', 'null'], minimum: 0 },
        episodeNumber: { type: ['integer', 'null'], minimum: 0 },
        title: { type: 'string', description: "The film's or the series' title." },
        episodeTitle: { type: ['string', 'null'] },
        releaseYear: { type: ['string', 'null'] },
        overview: { type: ['string', 'null'] },
        rating: { type: ['number', 'null'] },
        posterUrl: { type: ['string', 'null'], format: 'uri' },
        backdropUrl: { type: ['string', 'null'], format: 'uri' },
        durationSeconds: { type: ['integer', 'null'], minimum: 0 },
      },
    },
    PlaylistTrackEntry: {
      type: 'object',
      additionalProperties: false,
      required: ['entryId', 'kind', ...SONG_TRACK_REQUIRED],
      properties: {
        entryId: { type: 'string', description: 'The entry itself (a Jellyfin PlaylistItemId).' },
        kind: { const: 'track' },
        ...songTrackProperties(),
      },
    },
    PlaylistPageTrack: {
      type: 'object',
      additionalProperties: false,
      description: 'A song of the playlist, with its request.',
      required: ['entryId', 'kind', ...SONG_TRACK_REQUIRED, 'request'],
      properties: {
        entryId: { type: 'string', description: 'The entry itself (a Jellyfin PlaylistItemId).' },
        kind: { const: 'track' },
        ...songTrackProperties(),
        request: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['id', 'stage'],
          description: "The member's own request for the recording, when there is one.",
          properties: { id: { type: 'string' }, stage: { type: 'string', enum: [...REQUEST_STAGES] } },
        },
      },
    },
    FavoriteSong: {
      type: 'object',
      additionalProperties: false,
      required: [...SONG_TRACK_REQUIRED, 'favoritedAt'],
      properties: { ...songTrackProperties(), favoritedAt: dateTime },
    },
    FavoriteSongCollection: collection('#/components/schemas/FavoriteSong'),
    PlaylistOtherEntry: {
      type: 'object',
      additionalProperties: false,
      required: ['entryId', 'kind', 'title'],
      properties: {
        entryId: { type: 'string', description: 'The entry itself (a Jellyfin PlaylistItemId).' },
        kind: { const: 'other' },
        title: { type: 'string', description: 'What the catalog calls it.' },
      },
    },
    PlaylistDetails: {
      type: 'object',
      additionalProperties: false,
      description: 'A playlist with its entries in order.',
      required: [
        'id',
        'name',
        'media',
        'videoCount',
        'audioCount',
        'covers',
        'createdAt',
        'updatedAt',
        'entries',
        'durationSeconds',
      ],
      properties: {
        ...playlistSummaryProperties(),
        durationSeconds: { type: ['integer', 'null'], minimum: 0 },
        entries: {
          type: 'array',
          items: { $ref: '#/components/schemas/PlaylistEntry' },
        },
      },
    },
    PlaylistPage: {
      type: 'object',
      additionalProperties: false,
      description: "A playlist's page: its entries in order, each song with its request, and where it is synced from.",
      required: [
        'id',
        'name',
        'media',
        'videoCount',
        'audioCount',
        'covers',
        'createdAt',
        'updatedAt',
        'entries',
        'durationSeconds',
        'source',
      ],
      properties: {
        ...playlistSummaryProperties(),
        durationSeconds: { type: ['integer', 'null'], minimum: 0 },
        entries: {
          type: 'array',
          items: {
            oneOf: [
              { $ref: '#/components/schemas/PlaylistVideoEntry' },
              { $ref: '#/components/schemas/PlaylistPageTrack' },
              { $ref: '#/components/schemas/PlaylistOtherEntry' },
            ],
          },
        },
        source: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['provider', 'ownerName', 'lastSyncedAt'],
          description: 'The music platform the playlist is synced from, when it is.',
          properties: { provider: { type: 'string' }, ownerName: nullableString, lastSyncedAt: nullableDateTime },
        },
      },
    },
    PlaylistRequests: {
      type: 'object',
      additionalProperties: false,
      required: ['requested', 'remaining'],
      properties: {
        requested: { type: 'integer', minimum: 0, description: 'Songs requested by this call.' },
        remaining: {
          type: 'integer',
          minimum: 0,
          description:
            "Matched songs the library lacks that are still not requested: past this call's cap or the quota.",
        },
      },
    },
    PlaylistTitle: {
      description: 'A film, every episode of a series in order, or one episode; the library must hold it.',
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'tmdbId'],
          properties: { kind: { type: 'string', enum: ['movie', 'tv'] }, tmdbId: { type: 'integer', minimum: 1 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'tmdbId', 'seasonNumber', 'episodeNumber'],
          properties: {
            kind: { type: 'string', enum: ['episode'] },
            tmdbId: { type: 'integer', minimum: 1 },
            seasonNumber: { type: 'integer', minimum: 0 },
            episodeNumber: { type: 'integer', minimum: 0 },
          },
        },
      ],
    },
    PlaylistInput: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        titles: { type: 'array', maxItems: 20, items: { $ref: '#/components/schemas/PlaylistTitle' }, default: [] },
      },
    },
    PlaylistTitlesInput: {
      type: 'object',
      additionalProperties: false,
      required: ['titles'],
      properties: {
        titles: { type: 'array', minItems: 1, maxItems: 20, items: { $ref: '#/components/schemas/PlaylistTitle' } },
      },
    },
    PlaylistEntryPatch: {
      type: 'object',
      additionalProperties: false,
      required: ['position'],
      properties: { position: { type: 'integer', minimum: 0, description: 'The new place; 0 is first.' } },
    },
    MemberPatch: {
      type: 'object',
      additionalProperties: false,
      properties: {
        autoApprove: { type: 'boolean' },
        weeklyQuotas: {
          type: 'object',
          additionalProperties: false,
          properties: Object.fromEntries(
            ['movie', 'tv', 'music', 'book'].map((kind) => [
              kind,
              { type: ['integer', 'null'], minimum: 0, maximum: MAX_WEEKLY_QUOTA },
            ]),
          ),
        },
        role: { type: 'string', enum: ['admin', 'user'] },
      },
    },
    IndexerCollection: items('#/components/schemas/Indexer'),
    IndexerAddonManifest: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'name',
        'version',
        'description',
        'homepage',
        'auth',
        'config',
        'serves',
        'protocols',
        'duplicateOf',
      ],
      properties: {
        id: { type: 'string' },
        name: { type: 'string' },
        version: { type: ['string', 'null'] },
        description: { type: ['string', 'null'] },
        homepage: { type: ['string', 'null'] },
        auth: { type: 'string', enum: ['bearer', 'none'] },
        config: {
          type: 'array',
          description:
            'The settings the addon asks for. An indexer stores each value under `config.<key>`: a secret one in credentials, any other in options.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'label', 'type', 'required', 'secret', 'options'],
            properties: {
              key: { type: 'string' },
              label: { type: 'string' },
              type: { type: 'string', enum: [...ADDON_CONFIG_FIELD_TYPES] },
              required: { type: 'boolean' },
              secret: { type: 'boolean' },
              options: {
                type: 'array',
                items: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['value', 'label'],
                  properties: { value: { type: 'string' }, label: { type: 'string' } },
                },
              },
            },
          },
        },
        serves: { type: 'array', items: { type: 'string', enum: [...INDEXER_SERVED_KINDS] } },
        protocols: { type: 'array', items: { type: 'string' } },
        duplicateOf: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'name'],
              properties: { id: { type: 'string', format: 'uuid' }, name: { type: 'string' } },
            },
            { type: 'null' },
          ],
        },
      },
    },
    IndexerInput: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'endpoint', 'credentials', 'options', 'enabled'],
      properties: {
        description: { type: 'string' },
        kind: { type: 'string', enum: [...INDEXER_KINDS] },
        endpoint: { type: 'string', format: 'uri' },
        credentials: stringMap,
        options: stringMap,
        enabled: { type: 'boolean' },
        priority: { type: 'integer', minimum: 1, maximum: 99 },
      },
    },
    IndexerPatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        description: { type: ['string', 'null'] },
        kind: { type: 'string', enum: [...INDEXER_KINDS] },
        endpoint: { type: 'string', format: 'uri' },
        credentials: stringMapPatch,
        options: stringMapPatch,
        enabled: { type: 'boolean' },
        priority: { type: 'integer', minimum: 1, maximum: 99 },
      },
    },
    MediaSource: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'description',
        'kind',
        'connection',
        'enabled',
        'healthStatus',
        'healthMessage',
        'healthCheckedAt',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        id: { type: 'string' },
        description: nullableString,
        kind: { type: 'string', enum: ['tmdb'] },
        connection: { type: 'string', enum: ['proxy', 'direct'] },
        enabled: { type: 'boolean' },
        healthStatus: { type: 'string', enum: ['unknown', 'online', 'offline'] },
        healthMessage: nullableString,
        healthCheckedAt: nullableDateTime,
        createdAt: dateTime,
        updatedAt: dateTime,
        credentials: stringMap,
        options: stringMap,
      },
    },
    MediaSourceCollection: items('#/components/schemas/MediaSource'),
    MediaSourceInput: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'credentials', 'options', 'enabled'],
      properties: {
        description: { type: 'string' },
        kind: { type: 'string', enum: ['tmdb'] },
        connection: { type: 'string', enum: ['proxy', 'direct'] },
        credentials: stringMap,
        options: stringMap,
        enabled: { type: 'boolean' },
      },
    },
    MediaSourcePatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        description: { type: ['string', 'null'] },
        kind: { type: 'string', enum: ['tmdb'] },
        connection: { type: 'string', enum: ['proxy', 'direct'] },
        credentials: stringMapPatch,
        options: stringMapPatch,
        enabled: { type: 'boolean' },
      },
    },
    Downloader: {
      type: 'object',
      additionalProperties: false,
      description:
        'A shared downloader. Users other than administrators receive only id, description, kind, supportedSourceTypes, enabled, and healthStatus.',
      required: ['id', 'description', 'kind', 'supportedSourceTypes', 'enabled', 'healthStatus'],
      properties: {
        id: { type: 'string' },
        description: nullableString,
        kind: {
          type: 'string',
          enum: ['agent', 'hosted'],
          description: '`hosted` is the hosted downloader, which only the license sync creates and removes.',
        },
        supportedSourceTypes: { type: 'array', items: { type: 'string', enum: ['http', 'magnet', 'torrent_url'] } },
        enabled: { type: 'boolean' },
        healthStatus: { type: 'string', enum: ['unknown', 'online', 'offline'] },
        healthMessage: nullableString,
        healthCheckedAt: nullableDateTime,
        createdAt: dateTime,
        updatedAt: dateTime,
        node: {
          oneOf: [{ $ref: '#/components/schemas/DownloaderNode' }, { type: 'null' }],
          description: 'The node whose key is bound to this downloader, or null before a node joins.',
        },
        attachment: {
          $ref: '#/components/schemas/HostedAttachment',
          description: 'For the hosted downloader: its attachment at the cloud’s hosted-download service.',
        },
        activity: {
          type: 'object',
          additionalProperties: false,
          description: 'Listed for administrators: what runs on the downloader and what it fetched in the last 7 days.',
          required: ['activeCount', 'unfinishedCount', 'downloadBps', 'weekBytes'],
          properties: {
            activeCount: {
              type: 'integer',
              minimum: 0,
              description: 'Downloads on it that started and have not finished.',
            },
            unfinishedCount: { type: 'integer', minimum: 0, description: 'Downloads on it that have not finished.' },
            downloadBps: { type: 'integer', minimum: 0, description: 'The combined speed of its running downloads.' },
            weekBytes: {
              type: 'integer',
              minimum: 0,
              description: 'Bytes fetched by its downloads that were active in the last 7 days.',
            },
          },
        },
        totals: {
          description:
            'Listed for administrators with include=totals: what the node itself reports, or null when it is offline, predates the report or did not answer in time.',
          oneOf: [{ $ref: '#/components/schemas/DownloaderNodeTotals' }, { type: 'null' }],
        },
        options: stringMap,
      },
    },
    DownloadRetryInput: {
      type: 'object',
      additionalProperties: false,
      properties: {
        downloaderId: {
          type: 'string',
          format: 'uuid',
          description: 'Another enabled downloader to run the download on.',
        },
      },
    },
    HostedAttachment: {
      type: 'object',
      additionalProperties: false,
      required: ['attachmentId', 'status'],
      properties: {
        attachmentId: { type: 'string' },
        status: { type: 'string', enum: ['pending', 'joined', 'failed'] },
        error: { type: 'string' },
      },
    },
    License: {
      type: 'object',
      additionalProperties: false,
      required: ['services', 'manageUrl'],
      description:
        'This instance’s registration, account, services and license in the cloud, as of the last sync (ADR 0011).',
      properties: {
        instanceId: { type: 'string', description: 'The cloud’s id for this instance, once registered.' },
        account: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'name'],
          description: 'The cloud account the instance belongs to; absent while it is not connected.',
          properties: { id: { type: 'string' }, name: { type: 'string' } },
        },
        services: {
          type: 'array',
          description:
            'The cloud services the account may use, with their effective limits. A missing limit is unlimited.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'limits'],
            properties: {
              key: { type: 'string' },
              limits: { type: 'object', additionalProperties: { type: 'number' } },
            },
          },
        },
        license: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'edition', 'status', 'entitlements', 'limits'],
          description: 'Absent for an instance without a license.',
          properties: {
            id: { type: 'string' },
            edition: { type: 'string' },
            status: { type: 'string' },
            entitlements: { type: 'array', items: { type: 'string' } },
            limits: { type: 'object', additionalProperties: { type: 'number' } },
          },
        },
        hostedRefusal: hostedRefusal,
        hostedFailure: hostedFailure,
        manageUrl: {
          type: ['string', 'null'],
          format: 'uri',
          description:
            'Where the account holder manages instances in the cloud, as the cloud named it in the last sync; null before one.',
        },
        syncedAt: dateTime,
      },
    },
    HashCacheSettings: {
      type: 'object',
      additionalProperties: false,
      required: ['isReporting', 'hitsLeft'],
      description: 'This instance’s part in the shared hash cache, as the cloud keeps it.',
      properties: {
        isReporting: {
          type: 'boolean',
          description:
            'Whether the instance reports the hashes of files its nodes read. It may look hashes up only while it reports.',
        },
        hitsLeft: { type: 'integer', minimum: 0, description: 'Look-ups the account can still have answered.' },
        earningSuspendedUntil: { ...dateTime, description: 'Until when reports earn nothing, after a wrong one.' },
      },
    },
    LicenseSync: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'syncedAt', 'license'],
      description: 'One sync of this instance’s license with the cloud, and the license it brought.',
      properties: {
        id: { type: 'string', format: 'uuid' },
        syncedAt: dateTime,
        license: { $ref: '#/components/schemas/License' },
      },
    },
    LicenseClaim: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'userCode', 'verificationUri', 'verificationUriComplete', 'expiresAt'],
      description: 'A claim of this instance: the code an account holder approves in the cloud, and where.',
      properties: {
        id: { type: 'string', format: 'uuid' },
        userCode: { type: 'string' },
        verificationUri: { type: 'string', format: 'uri' },
        verificationUriComplete: { type: 'string', format: 'uri' },
        expiresAt: dateTime,
      },
    },
    LatestRelease: {
      type: 'object',
      required: ['version', 'tagName', 'url', 'notes', 'publishedAt'],
      properties: {
        version: { type: 'string' },
        tagName: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        notes: { type: ['string', 'null'] },
        publishedAt: { type: ['string', 'null'] },
      },
      additionalProperties: false,
    },
    InstanceVersion: {
      type: 'object',
      required: ['current', 'commit', 'updateAvailable', 'latest', 'repositoryUrl'],
      properties: {
        current: { type: 'string' },
        commit: { type: ['string', 'null'] },
        updateAvailable: { type: 'boolean' },
        latest: {
          oneOf: [{ $ref: '#/components/schemas/LatestRelease' }, { type: 'null' }],
        },
        repositoryUrl: { type: 'string', format: 'uri' },
      },
      additionalProperties: false,
    },
    OnboardingStatus: {
      type: 'object',
      required: ['required', 'steps'],
      properties: {
        required: { type: 'boolean' },
        steps: {
          type: 'object',
          required: ['downloader', 'indexer', 'storage'],
          properties: {
            downloader: {
              type: 'object',
              required: ['done', 'hosted', 'selfHostedCount'],
              properties: {
                done: { type: 'boolean' },
                hosted: { type: 'boolean' },
                selfHostedCount: { type: 'integer', minimum: 0 },
              },
              additionalProperties: false,
            },
            indexer: {
              type: 'object',
              required: ['done', 'count'],
              properties: {
                done: { type: 'boolean' },
                count: { type: 'integer', minimum: 0 },
              },
              additionalProperties: false,
            },
            storage: {
              type: 'object',
              required: ['done', 'count', 'healthyCount'],
              properties: {
                done: { type: 'boolean' },
                count: { type: 'integer', minimum: 0 },
                healthyCount: { type: 'integer', minimum: 0 },
              },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    Edition: {
      type: 'object',
      additionalProperties: false,
      required: [
        'edition',
        'editionName',
        'features',
        'usage',
        'upgrades',
        'account',
        'manageUrl',
        'proPurchaseUrl',
        'hostedPurchaseUrl',
        'license',
        'hostedDownload',
      ],
      properties: {
        edition: {
          type: 'string',
          description:
            'The edition the verified rules name, or `community` while the instance holds no license or verifies no rules.',
        },
        editionName: {
          type: ['string', 'null'],
          description: 'The name the cloud gives that edition; null for the community edition.',
        },
        features: {
          type: 'array',
          items: { type: 'string', enum: [...PRO_FEATURES] },
          description: 'The Pro features this instance may use, from the edition its rules name.',
        },
        upgrades: {
          type: 'array',
          description:
            'The editions above this one, lowest first, each with what it allows and where to buy it. A refusal names the cheapest that lifts it.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['key', 'name', 'quotas', 'features', 'purchaseUrl'],
            properties: {
              key: { type: 'string' },
              name: { type: 'string' },
              quotas: {
                type: 'object',
                additionalProperties: { type: ['integer', 'null'] },
                description: 'The cap this edition sets per limit; null lifts the cap.',
              },
              features: { type: 'array', items: { type: 'string', enum: [...PRO_FEATURES] } },
              purchaseUrl: { type: ['string', 'null'], format: 'uri' },
            },
          },
        },
        usage: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['limit', 'used', 'max', 'names'],
            properties: {
              limit: {
                type: 'string',
                enum: ['storages', 'downloadNodes', 'members', 'indexers', 'notificationChannels'],
              },
              used: { type: 'integer', minimum: 0 },
              max: {
                type: ['integer', 'null'],
                description: 'The cap the verified rules set for this edition; null when no edition binds it.',
              },
              names: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        account: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['id', 'name'],
          description: 'The cloud account the instance belongs to; null while it is not connected.',
          properties: { id: { type: 'string' }, name: { type: 'string' } },
        },
        manageUrl: {
          type: ['string', 'null'],
          format: 'uri',
          description: 'The cloud’s page to manage the account’s instances; null until a sync names it.',
        },
        proPurchaseUrl: {
          type: ['string', 'null'],
          format: 'uri',
          description: 'The cloud’s page to buy Pro for this instance; null until a sync names it.',
        },
        hostedPurchaseUrl: {
          type: ['string', 'null'],
          format: 'uri',
          description: 'The cloud’s hosted-download page; null until a sync names it.',
        },
        license: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['id', 'edition', 'syncedAt'],
          description: 'The license’s details, on any paid edition.',
          properties: {
            id: { type: 'string' },
            edition: { type: 'string' },
            syncedAt: { type: ['string', 'null'], format: 'date-time' },
            certificateImageSha256: {
              type: ['string', 'null'],
              description: 'SHA-256 of the synced license certificate image; null when none was supplied.',
            },
          },
        },
        hostedDownload: {
          type: 'object',
          additionalProperties: false,
          required: [
            'period',
            'resetsAt',
            'downloadedBytes',
            'uploadedBytes',
            'usedBytes',
            'available',
            'allowanceBytes',
            'refusal',
            'failure',
          ],
          description:
            'This month’s hosted-download traffic, metered by the instance, against the allowance its account may use.',
          properties: {
            period: { type: 'string', pattern: '^[0-9]{4}-[0-9]{2}$' },
            resetsAt: dateTime,
            downloadedBytes: { type: 'integer', minimum: 0 },
            uploadedBytes: { type: 'integer', minimum: 0 },
            usedBytes: { type: 'integer', minimum: 0 },
            available: { type: 'boolean', description: 'Whether the account may use hosted download.' },
            allowanceBytes: {
              type: ['integer', 'null'],
              description: 'The account’s monthly allowance; null when unlimited or unavailable.',
            },
            refusal: { ...hostedRefusal, type: ['string', 'null'], enum: [...hostedRefusal.enum, null] },
            failure: { ...hostedFailure, type: ['string', 'null'], enum: [...hostedFailure.enum, null] },
          },
        },
      },
    },
    DownloaderNodeTotals: {
      type: 'object',
      additionalProperties: false,
      required: [
        'activeCount',
        'waitingCount',
        'stoppedCount',
        'downloadBps',
        'uploadBps',
        'diskFreeBytes',
        'diskTotalBytes',
        'maxConcurrentTasks',
      ],
      properties: {
        activeCount: { type: 'integer', minimum: 0, description: 'Downloads running on the node.' },
        waitingCount: { type: 'integer', minimum: 0, description: 'Downloads waiting or paused on the node.' },
        stoppedCount: { type: 'integer', minimum: 0, description: 'Finished downloads the node still lists.' },
        downloadBps: { type: 'integer', minimum: 0, description: 'The node’s total download speed.' },
        uploadBps: { type: 'integer', minimum: 0, description: 'The node’s total upload speed to peers.' },
        diskFreeBytes: {
          type: ['integer', 'null'],
          minimum: 0,
          description: 'Bytes free on the disk of its download directory, null when the node cannot read it.',
        },
        diskTotalBytes: { type: ['integer', 'null'], minimum: 0 },
        maxConcurrentTasks: {
          type: ['integer', 'null'],
          minimum: 0,
          description: 'The most downloads the node runs at once, 0 for no limit, null when the node does not say.',
        },
      },
    },
    DownloaderNode: {
      type: 'object',
      additionalProperties: false,
      required: [
        'keyThumbprint',
        'nodeName',
        'joinedAt',
        'agentVersion',
        'agentCommit',
        'platform',
        'capabilities',
        'lastSeenAt',
      ],
      properties: {
        keyThumbprint: { type: 'string', description: 'The RFC 7638 thumbprint of the node key.' },
        nodeName: nullableString,
        joinedAt: dateTime,
        agentVersion: nullableString,
        agentCommit: {
          ...nullableString,
          description: 'The short commit the node was built from; null when the node did not report one.',
        },
        platform: { ...nullableString, description: "The node's GOOS/GOARCH, such as linux/amd64." },
        capabilities: {
          type: 'array',
          items: { type: 'string' },
          description: 'What the node said it supports when it last greeted the instance, such as magnet or http.',
        },
        lastSeenAt: { ...nullableDateTime, description: 'When the node was last heard from.' },
      },
    },
    NodePublicKey: {
      type: 'object',
      additionalProperties: false,
      required: ['kty', 'crv', 'x'],
      description: 'An Ed25519 public key as a JWK.',
      properties: {
        kty: { type: 'string', const: 'OKP' },
        crv: { type: 'string', const: 'Ed25519' },
        x: { type: 'string', pattern: '^[A-Za-z0-9_-]{43}$' },
      },
    },
    DownloaderJoinCode: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'joinCode', 'instanceUrl', 'expiresAt'],
      description: 'A one-time join code, valid for 24 hours. `<instanceUrl>#<joinCode>` is the join token.',
      properties: {
        id: { type: 'string', minLength: 1 },
        joinCode: { type: 'string', pattern: '^akj_[A-Za-z0-9_-]{43}$' },
        instanceUrl: { type: 'string', format: 'uri' },
        expiresAt: dateTime,
      },
    },
    DownloaderJoinCodeStatus: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'downloaderId', 'expiresAt', 'usedAt', 'revokedAt'],
      description: 'A join code without its secret: whether it was used or replaced.',
      properties: {
        id: { type: 'string', minLength: 1 },
        downloaderId: { type: 'string', format: 'uuid' },
        expiresAt: dateTime,
        usedAt: nullableDateTime,
        revokedAt: nullableDateTime,
      },
    },
    DownloaderJoinInput: {
      description: 'A node joins with a join code.',
      type: 'object',
      additionalProperties: false,
      required: ['joinCode', 'nodePublicKey'],
      properties: { joinCode: { type: 'string', minLength: 1 }, ...joiningNodeProperties },
    },
    DownloaderJoin: {
      type: 'object',
      additionalProperties: false,
      required: ['downloaderId', 'sessionUrl', 'nodeKeyThumbprint', 'links'],
      properties: {
        downloaderId: { type: 'string', format: 'uuid' },
        sessionUrl: { type: 'string', format: 'uri' },
        nodeKeyThumbprint: { type: 'string' },
        links: {
          type: 'object',
          additionalProperties: false,
          required: ['node'],
          properties: {
            node: { type: 'string', format: 'uri', description: 'The joined node, as Location names it.' },
          },
        },
      },
    },
    DownloaderCollection: items('#/components/schemas/Downloader'),
    DownloaderOrder: {
      ...items('#/components/schemas/Downloader'),
      description:
        'The enabled node downloaders, first choice first. A download that names no downloader goes to the first enabled, online one; one waiting in the hosted queue moves to the next online one.',
    },
    DownloaderOrderChange: {
      type: 'object',
      additionalProperties: false,
      required: ['order'],
      properties: {
        order: {
          type: 'array',
          maxItems: 100,
          uniqueItems: true,
          items: { type: 'string', format: 'uuid' },
          description: 'Downloader ids, first choice first; enabled ones it leaves out follow it.',
        },
      },
    },
    DownloaderInput: {
      type: 'object',
      additionalProperties: false,
      description: 'Fields it does not list are ignored, `endpoint` and `credentials` of earlier versions among them.',
      required: ['kind', 'options', 'enabled'],
      properties: {
        description: { type: 'string' },
        kind: {
          type: 'string',
          enum: ['agent'],
        },
        options: stringMap,
        enabled: { type: 'boolean' },
      },
    },
    DownloaderPatch: {
      type: 'object',
      additionalProperties: false,
      description: 'Fields it does not list are ignored, `endpoint` and `credentials` of earlier versions among them.',
      minProperties: 1,
      properties: {
        description: { type: ['string', 'null'] },
        kind: {
          type: 'string',
          enum: ['agent'],
        },
        options: stringMapPatch,
        enabled: { type: 'boolean' },
      },
    },
    CreateDownload: {
      type: 'object',
      additionalProperties: false,
      required: ['resourceRef'],
      properties: {
        resourceRef: { type: 'string', minLength: 1, maxLength: 8000 },
        downloaderId: {
          type: 'string',
          format: 'uuid',
          description:
            'The download node to run it on. Omit it with `storageId` to run the download on the node the instance picks, or without `storageId` to hand the file to the browser instead of a node.',
        },
        storageId: {
          type: 'string',
          format: 'uuid',
          description:
            'The storage it is stored in. Omit it for the default storage. Naming it without `downloaderId` runs the download on the node the instance picks.',
        },
        requestId: {
          type: 'string',
          format: 'uuid',
          description:
            'Administrators only: the approved request this remote release download fulfils. The release must be for the requested item and, for a season request, its title must name that season (alone or in a range); otherwise 409 request-season-mismatch. The request completes when the download completes.',
        },
        work: { $ref: '#/components/schemas/DownloadWorkLabel' },
      },
    },
    DownloadWorkLabel: {
      type: 'object',
      additionalProperties: false,
      description:
        'The work a release search looked for, kept on the download so the downloads list names it before the library holds it.',
      required: ['title', 'creators', 'imageUrl'],
      properties: {
        title: { type: 'string', minLength: 1, maxLength: 300 },
        creators: { type: 'array', maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 200 } },
        imageUrl: { type: ['string', 'null'], format: 'uri', maxLength: 2000 },
      },
    },
    DownloadWork: {
      type: 'object',
      additionalProperties: false,
      description: 'The work a download is for, composed on the server from what the instance holds.',
      required: [
        'kind',
        'mediaKey',
        'title',
        'creators',
        'year',
        'imageUrl',
        'backdropUrl',
        'overview',
        'seasonNumber',
        'episodeNumber',
      ],
      properties: {
        kind: { type: 'string', enum: [...DOWNLOAD_WORK_KINDS] },
        mediaKey: { type: 'string' },
        title: { type: 'string' },
        creators: { type: 'array', items: { type: 'string' } },
        year: { type: ['string', 'null'] },
        imageUrl: { type: ['string', 'null'] },
        backdropUrl: { type: ['string', 'null'] },
        overview: { type: ['string', 'null'] },
        seasonNumber: { type: ['integer', 'null'] },
        episodeNumber: { type: ['integer', 'null'] },
      },
    },
    LocalDownload: {
      description:
        'Temporary local handoff. expiresAt limits Airtrove metadata and file access; it does not expire the underlying magnet URI.',
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'kind', 'href', 'expiresAt', 'links'],
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', const: 'magnet' },
            href: { type: 'string', format: 'uri' },
            expiresAt: dateTime,
            links: { type: 'object', additionalProperties: { type: 'string', format: 'uri' } },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'kind', 'href', 'filename', 'mediaType', 'expiresAt', 'links'],
          properties: {
            id: { type: 'string' },
            kind: { type: 'string', const: 'file' },
            href: { type: 'string', format: 'uri' },
            filename: { type: 'string' },
            mediaType: { type: 'string' },
            expiresAt: dateTime,
            links: { type: 'object', additionalProperties: { type: 'string', format: 'uri' } },
          },
        },
      ],
      discriminator: { propertyName: 'kind' },
    },
    DownloadStatus: {
      type: 'string',
      enum: [...DOWNLOAD_STATUSES],
    },
    Download: {
      description:
        'A temporary local handoff when downloaderId is omitted, or a persisted remote task when it is supplied.',
      oneOf: [{ $ref: '#/components/schemas/LocalDownload' }, { $ref: '#/components/schemas/RemoteDownload' }],
    },
    RemoteDownload: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'resourceRef',
        'resourceKind',
        'resourceKey',
        'downloaderId',
        'downloaderName',
        'downloaderKind',
        'managementSupported',
        'monitoringSupported',
        'submissionRecoverySupported',
        'pollingRequired',
        'sourceType',
        'name',
        'targetFolder',
        'category',
        'tags',
        'status',
        'stage',
        'progress',
        'result',
        'error',
        'failureCode',
        'leftOutFiles',
        'createdAt',
        'updatedAt',
        'completedAt',
        'links',
      ],
      properties: {
        work: { $ref: '#/components/schemas/DownloadWork' },
        id: { type: 'string', format: 'uuid' },
        resourceRef: { type: 'string' },
        resourceKind: { type: 'string', enum: ['torrent'] },
        resourceKey: { type: 'string' },
        downloaderId: { type: 'string', format: 'uuid' },
        downloaderName: { type: 'string' },
        downloaderKind: {
          type: ['string', 'null'],
          enum: ['agent', 'hosted', null],
        },
        storageId: { type: ['string', 'null'], format: 'uuid' },
        infoHash: nullableString,
        managementSupported: {
          type: 'boolean',
          description: 'Whether the download can be paused now (it runs on its node) or resumed (it is paused).',
        },
        monitoringSupported: {
          type: 'boolean',
          description: 'Whether Airtrove can read progress and completion from this remote client.',
        },
        submissionRecoverySupported: {
          type: 'boolean',
          description: 'Whether uncertain submission can be reconciled without creating another remote task.',
        },
        pollingRequired: {
          type: 'boolean',
          description: 'Poll only while true; acceptance by a submission-only client is a handoff, not completion.',
        },
        sourceType: { type: 'string', enum: ['http', 'magnet', 'torrent_url'] },
        name: { type: 'string' },
        targetFolder: { type: 'string' },
        category: nullableString,
        tags: { type: 'array', items: { type: 'string' } },
        status: { $ref: '#/components/schemas/DownloadStatus' },
        queueReason: {
          type: 'string',
          enum: [...HOSTED_QUEUE_REASONS],
          description:
            "Why a hosted download waits in the cloud's queue, while its status is queued: the account runs as many tasks as its plan allows (account-limit), or the cloud's nodes have no room (pool-full).",
        },
        stage: { type: ['string', 'null'], enum: ['downloading', 'uploading', null] },
        progress: {
          type: 'object',
          additionalProperties: false,
          required: [
            'downloadedBytes',
            'storageUploadedBytes',
            'totalBytes',
            'downloadBps',
            'storageUploadBps',
            'connections',
            'seeders',
          ],
          properties: {
            downloadedBytes: { type: 'integer', minimum: 0 },
            storageUploadedBytes: { type: 'integer', minimum: 0 },
            totalBytes: { type: ['integer', 'null'], minimum: 0 },
            downloadBps: { type: 'integer', minimum: 0 },
            storageUploadBps: { type: 'integer', minimum: 0 },
            connections: connectionsProperty,
            seeders: seedersProperty,
          },
        },
        result: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['objectId', 'name', 'targetFolder'],
          properties: { objectId: nullableString, name: nullableString, targetFolder: nullableString },
        },
        error: nullableString,
        failureCode: failureCodeProperty,
        leftOutFiles: {
          type: 'array',
          description: 'The files of the download Airtrove did not archive, each with why, as of its last manifest.',
          items: { $ref: '#/components/schemas/LeftOutFile' },
        },
        createdAt: dateTime,
        updatedAt: dateTime,
        completedAt: nullableDateTime,
        links,
      },
    },
    LeftOutFile: {
      type: 'object',
      additionalProperties: false,
      required: ['path', 'reason'],
      properties: {
        path: { type: 'string', description: 'The path the node reported, inside the download.' },
        reason: { type: 'string', enum: [...LEFT_OUT_REASONS] },
      },
    },
    NoMatchingFilesProblem: {
      allOf: [
        { $ref: '#/components/schemas/Problem' },
        {
          type: 'object',
          required: ['leftOutFiles'],
          properties: { leftOutFiles: { type: 'array', items: { $ref: '#/components/schemas/LeftOutFile' } } },
        },
      ],
    },
    DownloadCollection: collection('#/components/schemas/RemoteDownload'),
    IngestCapabilities: {
      type: 'object',
      additionalProperties: false,
      required: ['storageKind', 'transfersShares', 'instantSources'],
      properties: {
        storageKind: { type: 'string' },
        transfersShares: { type: 'boolean', description: 'The drive saves a share of its own kind into itself.' },
        instantSources: {
          type: 'array',
          items: { type: 'string' },
          description:
            'Drives whose shares give every whole-file digest this drive asks for, so an instant copy of their files can be tried.',
        },
      },
    },
    IngestDestination: {
      type: 'object',
      additionalProperties: false,
      required: ['storageId', 'name', 'kind', 'isDefault', 'automaticFor', 'capabilities'],
      properties: {
        storageId: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
        kind: { type: 'string' },
        isDefault: { type: 'boolean' },
        automaticFor: {
          type: 'array',
          items: { type: 'string', enum: [...STORAGE_DIRECTORY_KEYS] },
          description: 'The kinds of work an automatic search brings onto this drive.',
        },
        capabilities: { anyOf: [{ $ref: '#/components/schemas/IngestCapabilities' }, { type: 'null' }] },
      },
    },
    IngestDestinationCollection: collection('#/components/schemas/IngestDestination'),
    IngestAttempt: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'kind', 'releaseTitle', 'storageName', 'status', 'reason', 'detail', 'createdAt', 'updatedAt'],
      properties: {
        id: { type: 'string' },
        kind: { type: 'string', enum: [...INGEST_ATTEMPT_KINDS] },
        releaseTitle: { type: 'string' },
        storageName: nullableString,
        status: { type: 'string', enum: [...INGEST_ATTEMPT_STATUSES] },
        reason: { type: ['string', 'null'], enum: [...SHARE_TRANSFER_FAILURES, null] },
        detail: nullableString,
        createdAt: dateTime,
        updatedAt: dateTime,
      },
    },
    IngestAttemptCollection: collection('#/components/schemas/IngestAttempt'),
    RequestAttemptInput: {
      type: 'object',
      additionalProperties: false,
      required: ['releaseId', 'storageId'],
      properties: {
        releaseId: { type: 'string', pattern: '^torrent:[0-9a-f]{64}$' },
        storageId: {
          type: 'string',
          format: 'uuid',
          description:
            'The drive to bring the share onto; the share is transferred onto its own drive and copied by digest onto another.',
        },
      },
    },
    IngestAttemptInput: {
      type: 'object',
      additionalProperties: false,
      required: ['releaseId', 'storageId', 'mediaKey'],
      properties: {
        releaseId: { type: 'string', pattern: '^torrent:[0-9a-f]{64}$' },
        storageId: {
          type: 'string',
          format: 'uuid',
          description:
            'The drive to bring the share onto; the share is transferred onto its own drive and copied by digest onto another.',
        },
        mediaKey: { type: 'string', description: 'The film or series the share is filed as, such as tmdb:movie:603.' },
      },
    },
    IngestAttemptFailedProblem: {
      allOf: [
        { $ref: '#/components/schemas/Problem' },
        {
          type: 'object',
          required: ['reason'],
          properties: { reason: { type: ['string', 'null'], enum: [...SHARE_TRANSFER_FAILURES, null] } },
        },
      ],
    },
    DownloadOverview: {
      type: 'object',
      additionalProperties: false,
      required: ['counts', 'downloadBps'],
      properties: {
        counts: {
          type: 'object',
          additionalProperties: false,
          description: 'How many of the caller’s downloads each status filter holds.',
          required: ['all', 'running', 'paused', 'completed', 'failed', 'canceled'],
          properties: {
            all: { type: 'integer', minimum: 0 },
            running: { type: 'integer', minimum: 0 },
            paused: { type: 'integer', minimum: 0 },
            completed: { type: 'integer', minimum: 0 },
            failed: { type: 'integer', minimum: 0 },
            canceled: { type: 'integer', minimum: 0 },
          },
        },
        downloadBps: {
          type: 'integer',
          minimum: 0,
          description: 'The running downloads’ combined download speed in bytes per second.',
        },
      },
    },
    DownloadSuspension: {
      type: 'object',
      additionalProperties: false,
      required: ['downloadId', 'createdAt', 'links'],
      properties: { downloadId: { type: 'string', format: 'uuid' }, createdAt: dateTime, links },
    },
    DownloadCancellation: {
      type: 'object',
      additionalProperties: false,
      required: ['downloadId', 'createdAt', 'links'],
      properties: { downloadId: { type: 'string', format: 'uuid' }, createdAt: dateTime, links },
    },
    DriveAuthorizationInput: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'clientId'],
      properties: {
        kind: { type: 'string', enum: DEVICE_DRIVES },
        appKey: {
          type: 'string',
          minLength: 1,
          maxLength: 256,
          description: 'Required for China Mobile Cloud Drive.',
        },
        clientId: { type: 'string', minLength: 1, maxLength: 256 },
        clientSecret: {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          writeOnly: true,
          description: 'Secret Key for Baidu and China Mobile Cloud Drive or Sign Key for Quark Drive.',
        },
      },
    },
    DriveAuthorization: {
      type: 'object',
      required: ['scan', 'expiresAt', 'interval'],
      properties: {
        scan: { type: 'string', description: 'Sealed state to send to the approval check.' },
        expiresAt: { type: 'integer', description: 'Expiration time in Unix milliseconds.' },
        interval: { type: 'integer', minimum: 1, description: 'Minimum seconds between checks.' },
        qrText: { type: 'string' },
        userCode: { type: 'string' },
        verificationUrl: { type: 'string', format: 'uri' },
      },
    },
    DriveAuthorizationCheckInput: {
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['scan'],
          properties: { scan: { type: 'string', minLength: 1, maxLength: 8192 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'source', 'clientId', 'clientSecret', 'accessToken', 'refreshToken'],
          properties: {
            kind: { type: 'string', const: 'quark' },
            source: { type: 'string', const: 'openlist' },
            clientId: { type: 'string', minLength: 1, maxLength: 256 },
            clientSecret: { type: 'string', minLength: 1, maxLength: 512, writeOnly: true },
            accessToken: { type: 'string', minLength: 1, maxLength: 1024, writeOnly: true },
            refreshToken: { type: 'string', minLength: 1, maxLength: 1024, writeOnly: true },
          },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'source', 'relay', 'accessToken', 'refreshToken'],
          properties: {
            kind: { type: 'string', const: 'baidu' },
            source: { type: 'string', const: 'openlist' },
            relay: { type: 'string', format: 'uri', minLength: 1, maxLength: 512 },
            accessToken: { type: 'string', minLength: 1, maxLength: 4096, writeOnly: true },
            refreshToken: { type: 'string', minLength: 1, maxLength: 4096, writeOnly: true },
          },
        },
      ],
    },
    DriveAuthorizationCheck: {
      type: 'object',
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['waiting', 'scanned', 'authorized'] },
        authorization: { type: 'string', description: 'Sealed approval to send with the storage credentials.' },
      },
    },
    StorageCredentialsInput: {
      type: 'object',
      additionalProperties: false,
      properties: {
        accessKeyId: { type: 'string', minLength: 1, maxLength: 256 },
        secretAccessKey: { type: 'string', minLength: 1, maxLength: 512 },
        sessionToken: { type: 'string', maxLength: 4096 },
        personalAccessToken: {
          type: 'string',
          minLength: 1,
          maxLength: 4096,
          writeOnly: true,
          description: 'PikPak personal access token. Other providers require their own authorization.',
        },
        authorization: {
          type: 'string',
          minLength: 1,
          maxLength: 8192,
          description:
            'Sealed approval received from ZPan, Aliyun Drive, 115, Guangya or Baidu. Send a new approval to replace the stored authorization.',
        },
        cookieCloud: {
          type: 'boolean',
          description:
            'Use the whitelisted drive session synced from CookieCloud for Quark, UC, Tianyi, 123 Pan or China Mobile Cloud Drive.',
        },
        clientId: { type: 'string', minLength: 1, maxLength: 512 },
        clientSecret: { type: 'string', maxLength: 512 },
        refreshToken: { type: 'string', minLength: 1, maxLength: 4096 },
        tenantId: { type: 'string', maxLength: 256 },
        tokenEndpoint: { type: 'string', format: 'uri' },
      },
    },
    Storage: {
      type: 'object',
      additionalProperties: false,
      description:
        'A shared storage. Users other than administrators receive only the enabled storages, with id, name, kind, isDefault, isEnabled, and healthStatus.',
      required: ['id', 'name', 'kind', 'isDefault', 'isEnabled', 'healthStatus'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
        kind: { type: 'string', enum: STORAGE_KINDS },
        endpoint: { type: 'string', format: 'uri' },
        bucket: { type: 'string' },
        region: { type: 'string' },
        prefix: nullableString,
        folderPath: nullableString,
        directories: { $ref: '#/components/schemas/StorageDirectories' },
        capacityBytes: { type: ['integer', 'null'], minimum: 1 },
        forcePathStyle: { type: 'boolean' },
        isDefault: { type: 'boolean' },
        isEnabled: { type: 'boolean' },
        credentialsConfigured: { type: 'boolean' },
        cookieCloud: { type: 'boolean' },
        healthStatus: { type: 'string', enum: ['unknown', 'online', 'offline'] },
        healthMessage: nullableString,
        healthCheckedAt: { type: ['integer', 'null'] },
        createdAt: { type: 'integer' },
        updatedAt: { type: 'integer' },
      },
    },
    StorageCollection: collection('#/components/schemas/Storage'),
    MediaFile: {
      type: 'object',
      additionalProperties: false,
      description:
        'A film or episode file an Airtrove downloader archived to a storage, located by its TMDB and IMDb ids.',
      required: [
        'id',
        'tmdbId',
        'imdbId',
        'mediaType',
        'seasonNumber',
        'episodeNumber',
        'storageId',
        'objectKey',
        'fileName',
        'sizeBytes',
        'quality',
        'createdAt',
      ],
      properties: {
        id: libraryFileId,
        tmdbId: { type: 'integer' },
        imdbId: { type: ['string', 'null'], description: 'Null when TMDB knows no IMDb id for the title.' },
        mediaType: { type: 'string', enum: [...MEDIA_FILE_MEDIA_TYPES] },
        seasonNumber: { type: ['integer', 'null'], description: 'Null for a film.' },
        episodeNumber: {
          type: ['integer', 'null'],
          description: 'Null for a film, or for a series file whose name names no episode.',
        },
        storageId: { type: 'string', format: 'uuid' },
        objectKey: { type: 'string', description: 'Where the file is in the storage.' },
        fileName: { type: 'string' },
        sizeBytes: { type: 'integer' },
        quality: {
          type: 'object',
          additionalProperties: false,
          required: ['resolution', 'source'],
          description: 'Picture quality read from the release and file names.',
          properties: {
            resolution: { type: 'string', enum: ['2160p', '1080p', '720p', '480p', '360p', 'other'] },
            source: { type: 'string', description: 'Release source such as bluray, webdl or remux, or unknown.' },
          },
        },
        createdAt: dateTime,
      },
    },
    MediaFileCollection: collection('#/components/schemas/MediaFile'),
    AvailabilityState: {
      type: 'string',
      enum: [...AVAILABILITY_STATES],
      description:
        'available: files are in the drive; downloading: a download in flight will bring it; requested: your own request is open; none.',
    },
    PlayableFile: {
      type: 'object',
      additionalProperties: false,
      description: 'An indexed film or episode file any member can play.',
      required: ['id', 'fileName', 'sizeBytes', 'quality', 'tech', 'seasonNumber', 'episodeNumber', 'links'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        fileName: { type: 'string' },
        sizeBytes: { type: 'integer' },
        quality: { $ref: '#/components/schemas/MediaFileQuality' },
        tech: { $ref: '#/components/schemas/MediaFileTech' },
        seasonNumber: { type: ['integer', 'null'] },
        episodeNumber: { type: ['integer', 'null'] },
        links: {
          type: 'object',
          additionalProperties: false,
          required: ['stream'],
          properties: { stream: { type: 'string', format: 'uri' } },
        },
      },
    },
    MediaFileQuality: {
      type: 'object',
      additionalProperties: false,
      required: ['resolution', 'source'],
      properties: { resolution: { type: 'string' }, source: { type: 'string' } },
    },
    MediaFileTech: {
      type: 'object',
      additionalProperties: false,
      description:
        "A file's container and codecs as its name states them; null where the name says nothing. Clients decide from these whether they can play it.",
      required: ['container', 'videoCodec', 'audioCodec', 'audioChannels', 'hdr', 'bitDepth'],
      properties: {
        container: { ...nullableString, description: '`mkv`, `mp4`, `webm`, `avi`, ...' },
        videoCodec: { ...nullableString, description: '`hevc`, `h264`, `av1`, `vp9`, `vc1`, `mpeg2`.' },
        audioCodec: {
          ...nullableString,
          description: '`truehd`, `dts-hd`, `dts`, `eac3`, `ac3`, `flac`, `opus`, `aac`, `mp3`.',
        },
        audioChannels: { ...nullableString, description: '`5.1`, `7.1`, `2.0`.' },
        hdr: { ...nullableString, description: '`dv` (Dolby Vision), `hdr10+`, `hdr10`, `hlg`.' },
        bitDepth: { type: ['integer', 'null'] },
      },
    },
    MediaVersion: {
      type: 'object',
      additionalProperties: false,
      description:
        'One version of a film or episode. Files with the same content are one version whatever storages hold them; it plays from its first location.',
      required: [
        'id',
        'fileName',
        'sizeBytes',
        'quality',
        'tech',
        'seasonNumber',
        'episodeNumber',
        'locations',
        'links',
      ],
      properties: {
        id: { ...libraryFileId, description: "The first location's file id." },
        fileName: { type: 'string' },
        sizeBytes: { type: 'integer' },
        quality: { $ref: '#/components/schemas/MediaFileQuality' },
        tech: { $ref: '#/components/schemas/MediaFileTech' },
        seasonNumber: { type: ['integer', 'null'] },
        episodeNumber: { type: ['integer', 'null'] },
        locations: {
          type: 'array',
          description: 'Enabled storages holding a copy, the one to play first first.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['fileId', 'storageId', 'storageName', 'links'],
            properties: {
              fileId: libraryFileId,
              storageId: { type: 'string', format: 'uuid' },
              storageName: { type: 'string' },
              links: {
                type: 'object',
                additionalProperties: false,
                required: ['stream'],
                properties: { stream: { type: 'string', format: 'uri' } },
              },
            },
          },
        },
        links: {
          type: 'object',
          additionalProperties: false,
          required: ['stream'],
          properties: { stream: { type: 'string', format: 'uri' } },
        },
      },
    },
    PlaybackSegment: {
      type: 'object',
      additionalProperties: false,
      required: ['start', 'end'],
      properties: { start: { type: 'number', minimum: 0 }, end: { type: 'number', minimum: 0 } },
    },
    PlaybackState: {
      type: 'object',
      additionalProperties: false,
      description: "The caller's place in a film or episode, shared with Jellyfin clients.",
      required: ['positionSeconds', 'durationSeconds', 'played', 'tracked', 'intro', 'credits'],
      properties: {
        positionSeconds: { type: 'number', minimum: 0 },
        durationSeconds: { type: ['number', 'null'], minimum: 0 },
        played: { type: 'boolean' },
        tracked: { type: 'boolean' },
        intro: { oneOf: [{ $ref: '#/components/schemas/PlaybackSegment' }, { type: 'null' }] },
        credits: { oneOf: [{ $ref: '#/components/schemas/PlaybackSegment' }, { type: 'null' }] },
      },
    },
    EpisodePlayback: {
      type: 'object',
      additionalProperties: false,
      description: "The caller's place in one catalogued episode.",
      required: ['seasonNumber', 'episodeNumber', 'positionSeconds', 'durationSeconds', 'played'],
      properties: {
        seasonNumber: { type: 'integer', minimum: 0 },
        episodeNumber: { type: 'integer', minimum: 0 },
        positionSeconds: { type: 'number', minimum: 0 },
        durationSeconds: { type: ['number', 'null'], minimum: 0 },
        played: { type: 'boolean' },
      },
    },
    SeriesPlayback: {
      type: 'object',
      additionalProperties: false,
      description: "The caller's play state across a series, shared with Jellyfin clients.",
      required: ['episodes', 'upNext'],
      properties: {
        episodes: { type: 'array', items: { $ref: '#/components/schemas/EpisodePlayback' } },
        upNext: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['seasonNumber', 'episodeNumber'],
              properties: {
                seasonNumber: { type: 'integer', minimum: 0 },
                episodeNumber: { type: 'integer', minimum: 0 },
              },
            },
            { type: 'null' },
          ],
        },
      },
    },
    PlaybackReport: {
      type: 'object',
      additionalProperties: false,
      required: ['positionSeconds', 'durationSeconds', 'stopped'],
      properties: {
        positionSeconds: { type: 'number', minimum: 0 },
        durationSeconds: { type: ['number', 'null'], minimum: 0 },
        stopped: { type: 'boolean' },
      },
    },
    PlaybackReportResult: {
      type: 'object',
      additionalProperties: false,
      required: ['tracked', 'played'],
      properties: { tracked: { type: 'boolean' }, played: { type: 'boolean' } },
    },
    ExternalSubtitle: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'language', 'label', 'format', 'isDefault', 'isForced', 'links'],
      properties: {
        id: { type: 'string' },
        language: { type: 'string' },
        label: { type: 'string' },
        format: { type: 'string' },
        isDefault: { type: 'boolean' },
        isForced: { type: 'boolean' },
        links: {
          type: 'object',
          additionalProperties: false,
          required: ['vtt'],
          properties: { vtt: { type: 'string', format: 'uri' } },
        },
      },
    },
    ExternalSubtitleCollection: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: { items: { type: 'array', items: { $ref: '#/components/schemas/ExternalSubtitle' } } },
    },
    EmbeddedTrack: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'index', 'language', 'title', 'isDefault', 'isForced'],
      properties: {
        kind: { type: 'string', enum: [...EMBEDDED_TRACK_KINDS] },
        index: { type: 'integer', minimum: 1 },
        language: { type: 'string' },
        title: { type: ['string', 'null'] },
        isDefault: { type: 'boolean' },
        isForced: { type: 'boolean' },
      },
    },
    EmbeddedTrackCollection: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: { items: { type: 'array', items: { $ref: '#/components/schemas/EmbeddedTrack' } } },
    },
    NotificationChannelConfig: {
      type: 'object',
      additionalProperties: false,
      description:
        'Settings by kind: telegram (botToken, chatId), bark (serverUrl, deviceKey), wecom and discord (url), email (email), ntfy (serverUrl, topic, token), webhook (url, secret; a secret is generated when none is given). Credentials (telegram botToken, bark deviceKey, wecom and discord url, ntfy token, webhook secret) are stored encrypted and returned masked as "••••" plus their last four characters; on an update, leaving one empty or sending its mask keeps it.',
      properties: Object.fromEntries(
        ['botToken', 'chatId', 'serverUrl', 'deviceKey', 'url', 'email', 'topic', 'token', 'secret'].map((name) => [
          name,
          { type: 'string', maxLength: 2000 },
        ]),
      ),
    },
    NotificationChannel: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'kind', 'label', 'config', 'language', 'sentToday', 'lastSentAt', 'lastError', 'createdAt'],
      properties: {
        id: { type: 'string' },
        kind: { type: 'string', enum: [...NOTIFICATION_CHANNEL_KINDS] },
        label: { type: 'string' },
        config: { $ref: '#/components/schemas/NotificationChannelConfig' },
        language: { type: 'string', enum: [...NOTIFICATION_LANGUAGES] },
        sentToday: { type: 'integer', minimum: 0, description: 'Notifications delivered since midnight UTC.' },
        lastSentAt: { type: ['string', 'null'], format: 'date-time' },
        lastError: { type: ['string', 'null'], description: "The last delivery's failure, until one succeeds." },
        createdAt: { type: 'string', format: 'date-time' },
      },
    },
    NotificationChannelCollection: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: { items: { type: 'array', items: { $ref: '#/components/schemas/NotificationChannel' } } },
    },
    NotificationChannelInput: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'label', 'config', 'language'],
      properties: {
        kind: { type: 'string', enum: [...NOTIFICATION_CHANNEL_KINDS] },
        label: { type: 'string', minLength: 1, maxLength: 80 },
        config: { $ref: '#/components/schemas/NotificationChannelConfig' },
        language: { type: 'string', enum: [...NOTIFICATION_LANGUAGES] },
      },
    },
    NotificationChannelPatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        label: { type: 'string', minLength: 1, maxLength: 80 },
        config: { $ref: '#/components/schemas/NotificationChannelConfig' },
        language: { type: 'string', enum: [...NOTIFICATION_LANGUAGES] },
      },
    },
    NotificationRoutes: {
      type: 'object',
      additionalProperties: false,
      required: ['routes'],
      properties: {
        routes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['event', 'targets'],
            properties: {
              event: { type: 'string', enum: [...NOTIFICATION_EVENTS] },
              targets: {
                type: 'array',
                items: { type: 'string' },
                description: 'Channel ids, and "requester" for the requester\'s own channel.',
              },
            },
          },
        },
      },
    },
    NotificationRouteInput: {
      type: 'object',
      additionalProperties: false,
      required: ['enabled'],
      properties: { enabled: { type: 'boolean' } },
    },
    MemberNotificationSettings: {
      type: 'object',
      additionalProperties: false,
      required: ['channel', 'events'],
      properties: {
        channel: { oneOf: [{ $ref: '#/components/schemas/NotificationChannel' }, { type: 'null' }] },
        events: { type: 'array', items: { type: 'string', enum: [...MEMBER_NOTIFICATION_EVENTS] } },
      },
    },
    MemberNotificationInput: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'config', 'language', 'events'],
      properties: {
        kind: { type: 'string', enum: [...NOTIFICATION_CHANNEL_KINDS] },
        config: { $ref: '#/components/schemas/NotificationChannelConfig' },
        language: { type: 'string', enum: [...NOTIFICATION_LANGUAGES] },
        events: { type: 'array', items: { type: 'string', enum: [...MEMBER_NOTIFICATION_EVENTS] } },
      },
    },
    NotificationWebhookSecret: {
      type: 'object',
      additionalProperties: false,
      required: ['secret'],
      properties: { secret: { type: 'string', description: 'The key webhook signatures are made with.' } },
    },
    NotificationTest: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'ok', 'error', 'sentAt'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        ok: { type: 'boolean' },
        error: { type: ['string', 'null'] },
        sentAt: dateTime,
      },
    },
    InboxMessage: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'event', 'title', 'text', 'link', 'read', 'createdAt'],
      properties: {
        id: { type: 'string' },
        event: { type: 'string', enum: [...NOTIFICATION_EVENTS] },
        title: { type: 'string' },
        text: { type: 'string' },
        link: { type: ['string', 'null'], description: 'The Airtrove page the message is about, as a path.' },
        read: { type: 'boolean' },
        createdAt: { type: 'string', format: 'date-time' },
      },
    },
    InboxPage: {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'unreadCount', 'pagination'],
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/InboxMessage' } },
        unreadCount: { type: 'integer', minimum: 0 },
        pagination,
      },
    },
    InboxMessagePatch: {
      type: 'object',
      additionalProperties: false,
      required: ['read'],
      properties: { read: { type: 'boolean', const: true } },
    },
    InstanceSettings: {
      type: 'object',
      additionalProperties: false,
      required: ['site', 'mail', 'streaming', 'trakt', 'stremioLiveStreamLimit', 'pauseLimitMinutes'],
      properties: {
        site: {
          type: 'object',
          additionalProperties: false,
          required: ['origin', 'source'],
          properties: {
            origin: { type: ['string', 'null'], format: 'uri' },
            source: { type: ['string', 'null'], enum: ['environment', 'setting', null] },
          },
        },
        mail: {
          type: 'object',
          additionalProperties: false,
          required: ['available', 'from'],
          properties: {
            available: { type: 'boolean', description: 'Whether the Cloudflare Email Service binding is attached.' },
            from: { type: ['string', 'null'], format: 'email' },
          },
        },
        streaming: {
          type: 'object',
          additionalProperties: false,
          required: ['available'],
          properties: {
            available: {
              type: 'boolean',
              description:
                'Whether the Worker is bound to the R2 stream buffer, so downloads play while they download.',
            },
          },
        },
        trakt: {
          type: 'object',
          additionalProperties: false,
          required: ['clientId', 'configured'],
          properties: { clientId: { type: ['string', 'null'] }, configured: { type: 'boolean' } },
        },
        stremioLiveStreamLimit: { type: 'integer', minimum: 1, maximum: 20 },
        pauseLimitMinutes: {
          type: 'integer',
          minimum: 1,
          maximum: 1440,
          description: 'Minutes a download may stay paused before it is canceled; 30 by default.',
        },
        lanDirectPlayEnabled: {
          type: 'boolean',
          description: 'Whether native Jellyfin clients on the same home network redirect to an online node over LAN.',
        },
        lanDirectPlayIpv4: {
          type: 'boolean',
          description: 'Whether IPv4 public IP matching is allowed for LAN direct play alongside IPv6 /64 matching.',
        },
      },
    },
    InstanceSettingsPatch: {
      type: 'object',
      additionalProperties: false,
      properties: {
        siteOrigin: { type: 'string', format: 'uri' },
        mailFrom: { type: ['string', 'null'], format: 'email' },
        trakt: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['clientId'],
          properties: { clientId: { type: 'string' }, clientSecret: { type: 'string', writeOnly: true } },
        },
        stremioLiveStreamLimit: { type: 'integer', minimum: 1, maximum: 20 },
        pauseLimitMinutes: {
          type: 'integer',
          minimum: 1,
          maximum: 1440,
          description: 'Minutes a download may stay paused before it is canceled; 30 by default.',
        },
        lanDirectPlayEnabled: {
          type: 'boolean',
          description: 'Whether native Jellyfin clients on the same home network redirect to an online node over LAN.',
        },
        lanDirectPlayIpv4: {
          type: 'boolean',
          description: 'Whether IPv4 public IP matching is allowed for LAN direct play alongside IPv6 /64 matching.',
        },
      },
    },
    ...identityOpenApiSchemas().account,
    MemberMetadataPreferences: {
      type: 'object',
      additionalProperties: false,
      required: ['language'],
      properties: {
        language: {
          type: ['string', 'null'],
          enum: ['zh-CN', 'en-US', 'original', null],
          description: "Null takes the instance's default display language.",
        },
      },
    },
    PlayerPreferences: {
      type: 'object',
      additionalProperties: false,
      required: ['defaultPlayer'],
      properties: { defaultPlayer: { type: 'string', enum: ['web', 'iina', 'vlc', 'infuse'] } },
    },
    PlayAddress: {
      type: 'object',
      additionalProperties: false,
      description: 'A short-lived address of a version that an external player opens without signing in.',
      required: ['url', 'expiresAt'],
      properties: { url: { type: 'string', format: 'uri' }, expiresAt: { type: 'string', format: 'date-time' } },
    },
    LibraryTitle: {
      type: 'object',
      additionalProperties: false,
      description: 'A film or series the drive holds.',
      required: ['mediaKey', 'kind', 'id', 'addedAt', 'anime', 'media'],
      properties: {
        mediaKey: { type: 'string', pattern: '^tmdb:(movie|tv):[1-9][0-9]*$' },
        kind: { type: 'string', enum: ['movie', 'tv'] },
        id: { type: 'integer', minimum: 1 },
        addedAt: { type: 'string', format: 'date-time', description: 'When its newest file entered the library.' },
        anime: { type: 'boolean', description: 'Animation by its genres.' },
        media: {
          description: 'The title summary, or null when the instance has no details for this title.',
          oneOf: [{ $ref: '#/components/schemas/ScreenTitleSummary' }, { type: 'null' }],
        },
      },
    },
    RecentLibraryTitle: {
      type: 'object',
      additionalProperties: false,
      description: "A film or series among the drive's newest additions.",
      required: ['mediaKey', 'kind', 'id', 'addedAt', 'anime', 'media', 'newEpisodes'],
      properties: {
        mediaKey: { type: 'string', pattern: '^tmdb:(movie|tv):[1-9][0-9]*$' },
        kind: { type: 'string', enum: ['movie', 'tv'] },
        id: { type: 'integer', minimum: 1 },
        addedAt: { type: 'string', format: 'date-time', description: 'When its newest file entered the library.' },
        anime: { type: 'boolean', description: 'Animation by its genres.' },
        media: {
          description: 'The title summary, or null when the instance has no details for this title.',
          oneOf: [{ $ref: '#/components/schemas/ScreenTitleSummary' }, { type: 'null' }],
        },
        newEpisodes: {
          description:
            'The season and number of episodes a series gained in its latest batch (files within a week of its newest); null for a film or a series that arrived whole.',
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['seasonNumber', 'episodeCount'],
              properties: {
                seasonNumber: { type: 'integer', minimum: 0 },
                episodeCount: { type: 'integer', minimum: 1 },
              },
            },
            { type: 'null' },
          ],
        },
      },
    },
    RecentLibraryTitles: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: { items: { type: 'array', items: { $ref: '#/components/schemas/RecentLibraryTitle' } } },
    },
    ContinueWatchingItem: {
      type: 'object',
      additionalProperties: false,
      description: 'A film or episode the caller stopped partway through.',
      required: [
        'kind',
        'tmdbId',
        'seasonNumber',
        'episodeNumber',
        'title',
        'episodeTitle',
        'backdropUrl',
        'stillUrl',
        'positionSeconds',
        'durationSeconds',
        'lastPlayedAt',
      ],
      properties: {
        kind: { type: 'string', enum: ['movie', 'episode'] },
        tmdbId: { type: 'integer', minimum: 1, description: "The film's TMDB id, or the series' for an episode." },
        seasonNumber: { type: ['integer', 'null'], minimum: 0 },
        episodeNumber: { type: ['integer', 'null'], minimum: 0 },
        logoUrl: { type: ['string', 'null'], format: 'uri' },
        title: { type: 'string', description: "The film's or the series' title." },
        episodeTitle: { type: ['string', 'null'] },
        backdropUrl: { type: ['string', 'null'], format: 'uri' },
        stillUrl: { type: ['string', 'null'], format: 'uri' },
        positionSeconds: { type: 'number', minimum: 0 },
        durationSeconds: { type: ['number', 'null'], minimum: 0 },
        lastPlayedAt: { type: 'string', format: 'date-time' },
      },
    },
    ContinueWatching: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: { items: { type: 'array', items: { $ref: '#/components/schemas/ContinueWatchingItem' } } },
    },
    LibraryTitles: pagedSchema(
      '#/components/schemas/LibraryTitle',
      {
        genres: {
          type: 'array',
          items: { type: 'string' },
          description: 'The genres of the titles of the chosen kind, for a genre filter.',
        },
      },
      ['genres'],
    ),
    AvailabilityDownload: {
      type: 'object',
      additionalProperties: false,
      description: 'A download in flight that will bring the title into the drive, whoever started it.',
      required: ['id', 'status', 'stage', 'downloadedBytes', 'totalBytes', 'progress', 'playable', 'links'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        status: { type: 'string' },
        stage: { type: ['string', 'null'], enum: ['downloading', 'uploading', null] },
        downloadedBytes: { type: 'integer' },
        totalBytes: { type: ['integer', 'null'] },
        progress: { type: ['number', 'null'], minimum: 0, maximum: 1 },
        playable: { type: 'boolean', description: 'Whether you may play it now, while it downloads.' },
        links: {
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['files'],
          description: "Present when playable: the download's playable files.",
          properties: { files: { type: 'string', format: 'uri' } },
        },
      },
    },
    AvailabilityRequest: {
      type: 'object',
      additionalProperties: false,
      description: 'Your latest request for the item, or for one season of a series.',
      required: ['id', 'status', 'seasonNumber', 'rejectionReason'],
      properties: {
        id: { type: 'string', format: 'uuid' },
        status: { type: 'string', enum: [...REQUEST_STATUSES] },
        seasonNumber: { type: ['integer', 'null'] },
        rejectionReason: nullableString,
      },
    },
    TitleAvailability: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaKey', 'kind', 'state', 'versions', 'seasons', 'downloads', 'requests'],
      properties: {
        mediaKey: { type: 'string' },
        kind: { type: 'string', enum: ['movie', 'tv'] },
        state: { $ref: '#/components/schemas/AvailabilityState' },
        versions: {
          type: 'array',
          description: "A film's versions, best quality first; empty for a series.",
          items: { $ref: '#/components/schemas/MediaVersion' },
        },
        seasons: {
          type: 'array',
          description: "A series' seasons with indexed files; empty for a film.",
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['seasonNumber', 'episodeCount'],
            properties: { seasonNumber: { type: 'integer' }, episodeCount: { type: 'integer' } },
          },
        },
        downloads: { type: 'array', items: { $ref: '#/components/schemas/AvailabilityDownload' } },
        requests: { type: 'array', items: { $ref: '#/components/schemas/AvailabilityRequest' } },
        filmMatches: {
          type: 'array',
          description: 'Imported entries that stand for this title and that the caller may correct.',
          items: { $ref: '#/components/schemas/FilmMatchRef' },
        },
      },
    },
    TitleAvailabilityCollection: items('#/components/schemas/TitleAvailability'),
    SeasonAvailability: {
      type: 'object',
      additionalProperties: false,
      required: [
        'mediaKey',
        'seasonNumber',
        'state',
        'episodes',
        'otherEpisodes',
        'unplacedFiles',
        'downloads',
        'request',
      ],
      properties: {
        mediaKey: { type: 'string' },
        seasonNumber: { type: 'integer' },
        state: { $ref: '#/components/schemas/AvailabilityState' },
        episodes: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['episodeNumber', 'state', 'versions', 'download'],
            properties: {
              episodeNumber: { type: 'integer' },
              state: { $ref: '#/components/schemas/AvailabilityState' },
              versions: { type: 'array', items: { $ref: '#/components/schemas/MediaVersion' } },
              download: {
                type: ['object', 'null'],
                additionalProperties: false,
                required: ['downloadId', 'fileIdx', 'playable', 'links'],
                properties: {
                  downloadId: { type: 'string', format: 'uuid' },
                  fileIdx: { type: ['integer', 'null'] },
                  playable: { type: 'boolean' },
                  links: {
                    type: ['object', 'null'],
                    additionalProperties: false,
                    required: ['stream'],
                    properties: { stream: { type: 'string', format: 'uri' } },
                  },
                },
              },
            },
          },
        },
        otherEpisodes: { $ref: '#/components/schemas/AvailabilityState' },
        unplacedFiles: { type: 'array', items: { $ref: '#/components/schemas/PlayableFile' } },
        downloads: { type: 'array', items: { $ref: '#/components/schemas/AvailabilityDownload' } },
        request: { oneOf: [{ $ref: '#/components/schemas/AvailabilityRequest' }, { type: 'null' }] },
      },
    },
    DownloadFile: {
      type: 'object',
      additionalProperties: false,
      description: 'A video file of a download that a player can open, while it downloads or once it is archived.',
      required: ['fileIdx', 'path', 'sizeBytes', 'links'],
      properties: {
        fileIdx: { type: 'integer', minimum: 0, description: "The file's position in its torrent." },
        path: { type: 'string' },
        sizeBytes: { type: 'integer', minimum: 0 },
        links: {
          type: 'object',
          additionalProperties: false,
          required: ['stream'],
          properties: { stream: { type: 'string', format: 'uri' } },
        },
      },
    },
    StremioAddonInstall: {
      type: 'object',
      additionalProperties: false,
      required: ['manifestUrl', 'installUrl'],
      properties: {
        manifestUrl: {
          type: 'string',
          format: 'uri',
          description: "The addon manifest URL; it carries the user's addon token.",
        },
        installUrl: { type: 'string', description: 'The same manifest as a stremio:// link that opens Stremio.' },
      },
    },
    DownloadFileCollection: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: { items: { type: 'array', items: { $ref: '#/components/schemas/DownloadFile' } } },
    },
    ...identityOpenApiSchemas().apiKeys,
    ...identityOpenApiSchemas().appPasswords,
    Subscription: {
      type: 'object',
      additionalProperties: false,
      description: 'An artist, an author or a series the caller follows for its new works.',
      required: [
        'id',
        'subject',
        'subjectKey',
        'mode',
        'scope',
        'bookFormats',
        'title',
        'subtitle',
        'imageUrl',
        'newCount',
        'createdAt',
      ],
      properties: {
        id: { type: 'string', format: 'uuid' },
        subject: { type: 'string', enum: [...SUBSCRIPTION_SUBJECTS] },
        subjectKey: { type: 'string' },
        mode: {
          type: 'string',
          enum: [...SUBSCRIPTION_MODES],
          description: '`notify` tells the caller of new works; `auto` requests them as the caller.',
        },
        scope: {
          type: ['string', 'null'],
          enum: [...SUBSCRIPTION_SCOPES, null],
          description:
            'An automatic artist or author follow: the works out from the day of the follow (`new`), or every one (`all`).',
        },
        bookFormats: {
          type: ['string', 'null'],
          enum: [...AUTHOR_FOLLOW_FORMATS, null],
          description: 'An author follow: the formats each book is got in.',
        },
        title: { type: 'string' },
        subtitle: nullableString,
        imageUrl: { type: ['string', 'null'], format: 'uri' },
        newCount: {
          type: 'integer',
          minimum: 0,
          description: 'New works since the caller last looked.',
        },
        createdAt: dateTime,
      },
    },
    SubscriptionCollection: collection('#/components/schemas/Subscription'),
    SubscriptionInput: {
      type: 'object',
      additionalProperties: false,
      description: 'Unset fields keep their value, or take the default on a new follow (`notify`, `new`, `ebook`).',
      properties: {
        mode: { type: 'string', enum: [...SUBSCRIPTION_MODES] },
        scope: { type: 'string', enum: [...SUBSCRIPTION_SCOPES] },
        bookFormats: { type: 'string', enum: [...AUTHOR_FOLLOW_FORMATS] },
      },
    },
    StorageScan: {
      type: 'object',
      additionalProperties: false,
      description:
        'A scan of a storage that identifies films, series, music and books under its root and adds them to the library.',
      required: [
        'id',
        'storageId',
        'status',
        'addedCount',
        'updatedCount',
        'failedCount',
        'unidentifiedCount',
        'lastError',
        'createdAt',
        'finishedAt',
      ],
      properties: {
        id: { type: 'string', format: 'uuid' },
        storageId: { type: 'string' },
        status: { type: 'string', enum: [...STORAGE_SCAN_STATUSES] },
        mode: { type: 'string', enum: ['incremental', 'full'] },
        strategy: {
          type: 'string',
          enum: ['changes', 'listing'],
          description: 'The scan reads the change log or lists the storage.',
        },
        processedCount: {
          type: 'integer',
          minimum: 0,
          description: 'Listed files inspected, including skipped files. The total is unknown until listing finishes.',
        },
        skippedCount: { type: 'integer', minimum: 0 },
        removedCount: { type: 'integer', minimum: 0 },
        foldersVisited: { type: 'integer', minimum: 0 },
        pendingFolders: {
          type: 'integer',
          minimum: 0,
          description: 'Discovered directories still waiting. More may be found.',
        },
        currentFolder: { type: 'string' },
        cancelRequested: { type: 'boolean' },
        addedCount: { type: 'integer', minimum: 0 },
        updatedCount: { type: 'integer', minimum: 0 },
        failedCount: {
          type: 'integer',
          minimum: 0,
          description: 'Files that failed during the scan, including failures queued for automatic retry.',
        },
        unidentifiedCount: {
          type: 'integer',
          minimum: 0,
          description: 'Files offered for manual matching after a successful lookup found no reliable match.',
        },
        lastError: { ...nullableString, description: 'Why the scan failed, or the last file that could not be added.' },
        createdAt: dateTime,
        finishedAt: nullableDateTime,
      },
    },
    StorageScanInput: {
      type: 'object',
      additionalProperties: false,
      required: ['storageId'],
      properties: {
        mode: {
          type: 'string',
          enum: ['incremental', 'full'],
          default: 'incremental',
          description: 'Full scans identify files again even when their revision is unchanged.',
        },
        storageId: { type: 'string', minLength: 1, maxLength: 200 },
      },
    },
    StorageScanCollection: collection('#/components/schemas/StorageScan'),
    StorageScanFileMatch: {
      description: 'The TMDB film, the episode of a TMDB series, the AirMeta album or the book a file is.',
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'mediaKey'],
          properties: { kind: { const: 'album' }, mediaKey: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'mediaKey'],
          properties: { kind: { const: 'book' }, mediaKey: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'tmdbId'],
          properties: { kind: { const: 'movie' }, tmdbId: { type: 'integer', minimum: 1 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'tmdbId', 'seasonNumber', 'episodeNumber'],
          properties: {
            kind: { const: 'tv' },
            tmdbId: { type: 'integer', minimum: 1 },
            seasonNumber: { type: 'integer', minimum: 0 },
            episodeNumber: { type: 'integer', minimum: 1 },
          },
        },
      ],
    },
    StorageScanFileMatchInput: {
      description: 'The manual match target submitted for an unidentified file.',
      oneOf: [
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'mediaKey'],
          properties: { kind: { const: 'album' }, mediaKey: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'mediaKey'],
          properties: { kind: { const: 'book' }, mediaKey: { type: 'string', minLength: 1, maxLength: 300 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'tmdbId'],
          properties: { kind: { const: 'movie' }, tmdbId: { type: 'integer', minimum: 1 } },
        },
        {
          type: 'object',
          additionalProperties: false,
          required: ['kind', 'tmdbId', 'seasonNumber', 'episodeNumber'],
          properties: {
            kind: { const: 'tv' },
            tmdbId: { type: 'integer', minimum: 1 },
            seasonNumber: { type: 'integer', minimum: 0 },
            episodeNumber: { type: 'integer', minimum: 1 },
            matchFolder: {
              type: 'boolean',
              description: 'When true, also match other unidentified video files in the same folder to this series.',
            },
          },
        },
      ],
    },
    StorageScanFile: {
      type: 'object',
      additionalProperties: false,
      description: 'A media file offered for manual matching, or the result of matching or skipping it.',
      required: [
        'id',
        'scanId',
        'storageId',
        'path',
        'name',
        'sizeBytes',
        'collectionType',
        'status',
        'reason',
        'error',
        'guess',
        'guessed',
        'media',
        'match',
        'scannedAt',
      ],
      properties: {
        id: { type: 'string', format: 'uuid' },
        scanId: { type: 'string', format: 'uuid' },
        storageId: { type: 'string' },
        path: { type: 'string', description: 'The file from the storage root.' },
        name: { type: 'string' },
        sizeBytes: { type: 'integer', minimum: 0 },
        collectionType: {
          type: 'string',
          enum: [...STORAGE_SCAN_COLLECTION_TYPES],
          description: 'The media kind detected from the file.',
        },
        status: {
          type: 'string',
          enum: [...STORAGE_SCAN_FILE_STATUSES],
          description: 'Skipped and matched files are not offered again by later scans.',
        },
        reason: {
          type: 'string',
          const: 'no_match',
          description: 'The catalog returned no reliable match.',
        },
        error: { type: 'null' },
        guess: {
          type: 'object',
          additionalProperties: false,
          description:
            'What the file path says: the film, series, album or book title the scan searched for, and the album artist or book author when the path names one.',
          required: ['title', 'creator', 'year', 'seasonNumber', 'episodeNumber'],
          properties: {
            title: { type: 'string' },
            creator: { type: ['string', 'null'] },
            year: { type: ['integer', 'null'] },
            seasonNumber: { type: ['integer', 'null'] },
            episodeNumber: { type: ['integer', 'null'] },
          },
        },
        guessed: {
          type: 'boolean',
          description: 'A TMDB search for the guessed title found a likely match when the scan recorded the file.',
        },
        media: {
          type: ['object', 'null'],
          additionalProperties: false,
          description: 'What the storage reports about the video (Google Drive, OneDrive); null when nothing.',
          required: ['width', 'height', 'durationSeconds', 'videoCodec', 'audioCodec', 'audioChannels'],
          properties: {
            width: { type: ['integer', 'null'] },
            height: { type: ['integer', 'null'] },
            durationSeconds: { type: ['integer', 'null'] },
            videoCodec: nullableString,
            audioCodec: nullableString,
            audioChannels: { type: ['integer', 'null'] },
          },
        },
        match: { oneOf: [{ $ref: '#/components/schemas/StorageScanFileMatch' }, { type: 'null' }] },
        matchedCount: {
          type: 'integer',
          minimum: 1,
          description: 'Total files matched in this request when matching a folder.',
        },
        scannedAt: { ...dateTime, description: 'When the latest scan found the file.' },
      },
    },
    StorageScanFiles: pagedSchema(
      '#/components/schemas/StorageScanFile',
      {
        countsByStorage: {
          type: 'object',
          additionalProperties: { type: 'integer', minimum: 1 },
          description:
            'Files awaiting manual matching per storage, across all pages and regardless of the storageId filter.',
        },
      },
      ['countsByStorage'],
    ),
    StorageScanFileCandidate: {
      description: 'A film or series, album, or book the system guesses a file is, best first.',
      oneOf: [
        scanCandidate('video', 'media', '#/components/schemas/ScreenTitleSummary'),
        scanCandidate('album', 'album', '#/components/schemas/AlbumSummary'),
        scanCandidate('book', 'book', '#/components/schemas/BookSummary'),
      ],
    },
    StorageScanFileCandidates: items('#/components/schemas/StorageScanFileCandidate'),
    AdminDownloadTask: {
      type: 'object',
      additionalProperties: false,
      description: 'Any user’s download, with who asked for it and the request it fulfils.',
      required: adminDownloadTaskRequired,
      properties: adminDownloadTaskProperties,
    },
    AdminDownloadTaskPage: {
      type: 'object',
      additionalProperties: false,
      required: ['items', 'pagination', 'counts'],
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/AdminDownloadTask' } },
        pagination,
        counts: {
          type: 'object',
          additionalProperties: false,
          description: 'How many downloads each group holds under the same node and requester filters.',
          required: ['all', 'active', 'queued', 'completed', 'failed'],
          properties: {
            all: { type: 'integer', minimum: 0 },
            active: { type: 'integer', minimum: 0 },
            queued: { type: 'integer', minimum: 0 },
            completed: { type: 'integer', minimum: 0 },
            failed: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    AdminDownloadTaskDetails: {
      type: 'object',
      additionalProperties: false,
      description: 'A download with its torrent’s pieces and files and where it is stored.',
      required: [...adminDownloadTaskRequired, 'storage', 'destination', 'pieces', 'files', 'watch', 'live'],
      properties: {
        ...adminDownloadTaskProperties,
        storage: {
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'name'],
              properties: { id: { type: 'string' }, name: { type: 'string' } },
            },
            { type: 'null' },
          ],
        },
        destination: { ...nullableString, description: 'The storage folder it is written to, once chosen.' },
        pieces: {
          description: 'The torrent’s pieces, while its node reports them.',
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['count', 'length'],
              properties: { count: { type: 'integer', minimum: 0 }, length: { type: 'integer', minimum: 0 } },
            },
            { type: 'null' },
          ],
        },
        files: {
          type: 'array',
          description: 'The torrent’s files while it runs, the stored files once archived.',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'sizeBytes'],
            properties: { path: { type: 'string' }, sizeBytes: { type: 'integer', minimum: 0 } },
          },
        },
        watch: {
          description:
            'The title the web player streams while it downloads: its film, or the first episode its torrent holds of the requested season. Null when it cannot stream now or matches no title.',
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'tmdbId'],
              properties: { kind: { type: 'string', enum: ['movie'] }, tmdbId: { type: 'integer', minimum: 1 } },
            },
            {
              type: 'object',
              additionalProperties: false,
              required: ['kind', 'tmdbId', 'seasonNumber', 'episodeNumber'],
              properties: {
                kind: { type: 'string', enum: ['episode'] },
                tmdbId: { type: 'integer', minimum: 1 },
                seasonNumber: { type: 'integer', minimum: 0 },
                episodeNumber: { type: 'integer', minimum: 0 },
              },
            },
            { type: 'null' },
          ],
        },
        live: {
          description:
            'What the node reports of the running download when the detail is read: its connections, seeders, peers and the progress of each file. Null when the download is not running on a node, or its node is offline or too old to report it.',
          oneOf: [
            {
              type: 'object',
              additionalProperties: false,
              required: ['connections', 'seeders', 'peers', 'files'],
              properties: {
                connections: { type: 'integer', minimum: 0 },
                seeders: { type: ['integer', 'null'], minimum: 0, description: 'Null for a web download.' },
                peers: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['address', 'client', 'downloadBps', 'uploadBps', 'progress'],
                    properties: {
                      address: { type: 'string' },
                      client: { ...nullableString, description: 'The peer’s client, when its peer id names one.' },
                      downloadBps: { type: 'integer', minimum: 0 },
                      uploadBps: { type: 'integer', minimum: 0 },
                      progress: { type: 'number', minimum: 0, maximum: 1 },
                    },
                  },
                },
                files: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    required: ['path', 'sizeBytes', 'completedBytes'],
                    properties: {
                      path: { type: 'string' },
                      sizeBytes: { type: 'integer', minimum: 0 },
                      completedBytes: { type: 'integer', minimum: 0 },
                    },
                  },
                },
              },
            },
            { type: 'null' },
          ],
        },
      },
    },
    StorageUsageReport: {
      type: 'object',
      additionalProperties: false,
      description: 'How full each enabled storage is, by kind of content, and how many titles the library holds.',
      required: ['storages', 'library'],
      properties: {
        storages: {
          type: 'array',
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['storageId', 'totalBytes', 'usedBytes', 'byKind'],
            properties: {
              storageId: { type: 'string' },
              totalBytes: {
                type: ['integer', 'null'],
                description: 'The drive quota; null for a storage that reports none (S3) or could not be reached.',
              },
              usedBytes: { type: ['integer', 'null'] },
              account: {
                type: ['object', 'null'],
                additionalProperties: false,
                properties: {
                  name: nullableString,
                  tier: nullableString,
                },
              },
              byKind: {
                type: 'object',
                additionalProperties: false,
                required: ['movie', 'series', 'music', 'book', 'unidentified'],
                properties: {
                  movie: { type: 'integer', minimum: 0 },
                  series: { type: 'integer', minimum: 0 },
                  music: { type: 'integer', minimum: 0 },
                  book: { type: 'integer', minimum: 0 },
                  unidentified: { type: 'integer', minimum: 0 },
                },
              },
            },
          },
        },
        library: {
          type: 'object',
          additionalProperties: false,
          required: ['movies', 'series', 'episodes'],
          properties: {
            movies: { type: 'integer', minimum: 0 },
            series: { type: 'integer', minimum: 0 },
            episodes: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    Request: {
      type: 'object',
      additionalProperties: false,
      description:
        'A user asking for a film, a season of a series, a book or an album; administrators approve or reject it.',
      required: [
        'id',
        'mediaKey',
        'kind',
        'seasonNumber',
        'title',
        'year',
        'imageUrl',
        'status',
        'stage',
        'rejectionReason',
        'requester',
        'subscriptionId',
        'fulfilmentMessage',
        'fulfilmentDetail',
        'nextSearchAt',
        'nextAirDate',
        'createdAt',
        'updatedAt',
        'links',
      ],
      properties: {
        id: { type: 'string', format: 'uuid' },
        mediaKey: { type: 'string' },
        kind: { type: 'string', enum: ['movie', 'tv', 'book', 'music'] },
        seasonNumber: { type: ['integer', 'null'] },
        bookFormat: {
          type: ['string', 'null'],
          enum: ['ebook', 'audiobook', null],
          description:
            'A book request asked for in one format: that format. Null for a book asked for whole, in each format a release is found in, and for anything else.',
        },
        title: { type: 'string' },
        year: nullableString,
        imageUrl: { type: ['string', 'null'], format: 'uri' },
        status: { type: 'string', enum: [...REQUEST_STATUSES] },
        stage: { type: 'string', enum: [...REQUEST_STAGES] },
        rejectionReason: nullableString,
        requester: {
          type: 'object',
          additionalProperties: false,
          required: ['id', 'name'],
          properties: { id: { type: 'string' }, name: { type: 'string' } },
        },
        subscriptionId: {
          type: ['string', 'null'],
          format: 'uuid',
          description:
            'The follow or outside list that requested it, when one did; ending it withdraws the request while it has not started downloading, unless another of the caller’s follows or lists also asks for it.',
        },
        fulfilmentMessage: {
          type: ['string', 'null'],
          enum: [...FULFILMENT_MESSAGES, null],
          description:
            'A fulfilment message, or the reason code when metadata rejects the request: request-source-off or request-item-unknown. See rejectionReason for the detail.',
        },
        fulfilmentDetail: {
          description:
            'With no-release: how many releases the last search found, and why the rules turned them down, most common first.',
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['found', 'rejections'],
          properties: {
            found: { type: 'integer', minimum: 1 },
            rejections: { type: 'array', items: { type: 'string', enum: [...REJECTION_REASONS] } },
          },
        },
        nextSearchAt: nullableDateTime,
        nextAirDate: { type: ['string', 'null'], format: 'date' },
        release: {
          description: 'Administrators only: the release that fulfils the request.',
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['title', 'grade'],
          properties: { title: { type: 'string' }, grade: nullableString },
        },
        download: {
          description: 'Present with include=download: the linked download, or null before one is started.',
          type: ['object', 'null'],
          additionalProperties: false,
          required: ['id', 'status', 'downloadedBytes', 'totalBytes'],
          properties: {
            id: { type: 'string' },
            status: { type: 'string' },
            downloadedBytes: { type: 'integer' },
            totalBytes: { type: ['integer', 'null'] },
          },
        },
        createdAt: dateTime,
        updatedAt: dateTime,
        links,
      },
    },
    RequestCollection: {
      ...collection('#/components/schemas/Request'),
      additionalProperties: false,
      required: ['items', 'pagination', 'counts'],
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/Request' } },
        pagination,
        counts: {
          type: 'object',
          additionalProperties: false,
          description:
            'How many requests the caller sees under each tab, under the same visibility as the list: only the caller’s own for everyone else, every request for administrators.',
          required: ['active', 'completed', 'rejected', 'pending', 'attention'],
          properties: {
            active: { type: 'integer', minimum: 0 },
            completed: { type: 'integer', minimum: 0 },
            rejected: { type: 'integer', minimum: 0 },
            pending: { type: 'integer', minimum: 0 },
            attention: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    RequestInput: {
      type: 'object',
      additionalProperties: false,
      required: ['mediaKey'],
      properties: {
        mediaKey: {
          type: 'string',
          minLength: 1,
          maxLength: 300,
          description:
            "For songs, use an AirMeta song or an identified track from one of the caller's music lists. Both request the AirMeta song.",
        },
        seasonNumber: {
          type: 'integer',
          minimum: 0,
          maximum: 1000,
          description: 'Required for a series and not allowed otherwise.',
        },
        bookFormat: {
          type: 'string',
          enum: ['ebook', 'audiobook'],
          description: 'A book only: the format to get. An ebook when left out; a member may request both.',
        },
      },
    },
    OwnRequestPolicy: {
      type: 'object',
      additionalProperties: false,
      required: ['autoApprove', 'weeklyQuotas'],
      properties: {
        autoApprove: {
          type: 'boolean',
          description: "Whether the caller's requests are approved as they are made; always true for an administrator.",
        },
        weeklyQuotas: {
          type: 'object',
          additionalProperties: false,
          description: 'Each kind the caller has a weekly quota for; empty for an administrator.',
          properties: Object.fromEntries(
            ['movie', 'tv', 'music', 'book'].map((kind) => [kind, { $ref: '#/components/schemas/OwnWeeklyQuota' }]),
          ),
        },
      },
    },
    OwnWeeklyQuota: {
      type: 'object',
      additionalProperties: false,
      required: ['limit', 'remaining', 'retryAt'],
      properties: {
        limit: { type: 'integer', minimum: 0 },
        remaining: {
          type: 'integer',
          minimum: 0,
          description: 'Requests of this kind still possible in the last seven days.',
        },
        retryAt: {
          type: ['string', 'null'],
          format: 'date-time',
          description: 'When the next request frees up while none remain; null otherwise or for a quota of 0.',
        },
      },
    },
    RequestRejectionInput: {
      type: 'object',
      additionalProperties: false,
      properties: { reason: { type: 'string', maxLength: 500 } },
    },
    StorageDirectories: {
      type: 'object',
      additionalProperties: false,
      properties: {
        movie: { type: ['string', 'null'], maxLength: 500 },
        tv: { type: ['string', 'null'], maxLength: 500 },
        music: { type: ['string', 'null'], maxLength: 500 },
        ebook: { type: ['string', 'null'], maxLength: 500 },
        audiobook: { type: ['string', 'null'], maxLength: 500 },
      },
    },
    StorageRouting: {
      type: 'object',
      additionalProperties: false,
      properties: {
        movie: { type: ['string', 'null'], format: 'uuid' },
        tv: { type: ['string', 'null'], format: 'uuid' },
        music: { type: ['string', 'null'], format: 'uuid' },
        ebook: { type: ['string', 'null'], format: 'uuid' },
        audiobook: { type: ['string', 'null'], format: 'uuid' },
      },
    },
    CookieCloudInput: {
      type: 'object',
      additionalProperties: false,
      properties: {
        endpoint: { type: 'string', minLength: 1, maxLength: 512 },
        uuid: { type: 'string', minLength: 1, maxLength: 128 },
        password: { type: 'string', minLength: 1, maxLength: 512, writeOnly: true },
      },
    },
    CookieCloudSummary: {
      type: 'object',
      additionalProperties: false,
      required: ['configured', 'endpoint', 'uuid', 'syncedAt', 'drives'],
      properties: {
        configured: { type: 'boolean' },
        endpoint: { type: ['string', 'null'] },
        uuid: { type: ['string', 'null'] },
        syncedAt: { type: ['integer', 'null'] },
        drives: { type: 'array', items: { type: 'string', enum: [...COOKIE_CLOUD_DRIVE_KINDS] } },
      },
    },
    StorageRoutingDocument: {
      type: 'object',
      additionalProperties: false,
      required: ['routing'],
      properties: {
        routing: { $ref: '#/components/schemas/StorageRouting' },
      },
    },
    StorageInput: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'kind', 'credentials'],
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        kind: { type: 'string', enum: STORAGE_KINDS },
        endpoint: { type: 'string', format: 'uri' },
        bucket: { type: 'string', minLength: 1, maxLength: 255 },
        region: { type: 'string', minLength: 1, maxLength: 64 },
        prefix: { type: ['string', 'null'], maxLength: 512 },
        folderPath: { type: ['string', 'null'], maxLength: 512 },
        directories: { oneOf: [{ $ref: '#/components/schemas/StorageDirectories' }, { type: 'null' }] },
        capacityBytes: { type: ['integer', 'null'], minimum: 1 },
        forcePathStyle: { type: 'boolean' },
        isDefault: { type: 'boolean' },
        isEnabled: { type: 'boolean' },
        credentials: { $ref: '#/components/schemas/StorageCredentialsInput' },
      },
    },
    StoragePatch: {
      type: 'object',
      additionalProperties: false,
      minProperties: 1,
      properties: {
        name: { type: 'string', minLength: 1, maxLength: 120 },
        endpoint: { type: 'string', format: 'uri' },
        bucket: { type: 'string', minLength: 1, maxLength: 255 },
        region: { type: 'string', minLength: 1, maxLength: 64 },
        prefix: { type: ['string', 'null'], maxLength: 512 },
        folderPath: { type: ['string', 'null'], maxLength: 512 },
        directories: { oneOf: [{ $ref: '#/components/schemas/StorageDirectories' }, { type: 'null' }] },
        capacityBytes: { type: ['integer', 'null'], minimum: 1 },
        forcePathStyle: { type: 'boolean' },
        isDefault: { type: 'boolean' },
        isEnabled: { type: 'boolean' },
        credentials: {
          type: ['object', 'null'],
          additionalProperties: false,
          properties: {
            accessKeyId: { type: 'string', minLength: 1, maxLength: 256 },
            secretAccessKey: { type: 'string', minLength: 1, maxLength: 512 },
            sessionToken: { type: 'string', maxLength: 4096 },
            personalAccessToken: {
              type: 'string',
              minLength: 1,
              maxLength: 4096,
              writeOnly: true,
              description: 'PikPak personal access token. Other providers require their own authorization.',
            },
            authorization: {
              type: 'string',
              minLength: 1,
              maxLength: 8192,
              description: 'A new sealed approval replaces the stored tokens.',
            },
            cookieCloud: {
              type: 'boolean',
              description: 'Switch this drive to use the whitelisted session synced from CookieCloud.',
            },
            clientId: { type: 'string', minLength: 1, maxLength: 512 },
            clientSecret: { type: 'string', maxLength: 512 },
            refreshToken: { type: 'string', minLength: 1, maxLength: 4096 },
            tenantId: { type: 'string', maxLength: 256 },
            tokenEndpoint: { type: 'string', format: 'uri' },
          },
        },
      },
    },
    GoogleDriveAuthorizationInput: {
      type: 'object',
      additionalProperties: false,
      required: ['clientId', 'clientSecret'],
      properties: {
        clientId: { type: 'string', minLength: 1, maxLength: 512 },
        clientSecret: { type: 'string', minLength: 1, maxLength: 512 },
      },
    },
    GoogleDriveAuthorization: {
      type: 'object',
      additionalProperties: false,
      required: ['authorizationUrl'],
      properties: {
        authorizationUrl: { type: 'string', format: 'uri' },
      },
    },
    OneDriveAuthorizationInput: {
      type: 'object',
      additionalProperties: false,
      required: ['clientId'],
      properties: {
        clientId: { type: 'string', minLength: 1, maxLength: 512 },
        clientSecret: { type: 'string', maxLength: 512 },
        tenantId: {
          type: 'string',
          maxLength: 256,
          description: 'The Microsoft tenant to sign in to, such as organizations or a tenant id. Defaults to common.',
        },
      },
    },
    OneDriveAuthorization: {
      type: 'object',
      additionalProperties: false,
      required: ['authorizationUrl'],
      properties: {
        authorizationUrl: { type: 'string', format: 'uri' },
      },
    },
    AliyunDriveAuthorizationInput: {
      type: 'object',
      additionalProperties: false,
      required: ['clientId', 'clientSecret'],
      properties: {
        clientId: { type: 'string', minLength: 1, maxLength: 512, description: 'The App ID of the caller’s own app.' },
        clientSecret: { type: 'string', minLength: 1, maxLength: 512, description: 'The App Secret of that app.' },
      },
    },
    AliyunDriveAuthorization: {
      type: 'object',
      additionalProperties: false,
      required: ['authorizationUrl'],
      properties: {
        authorizationUrl: { type: 'string', format: 'uri' },
      },
    },
    AliyunDriveScanInput: {
      type: 'object',
      additionalProperties: false,
      required: ['relay'],
      properties: {
        relay: {
          type: 'string',
          format: 'uri',
          maxLength: 512,
          description:
            'The online API that holds an Aliyun Drive open platform app and renews its sign-ins, such as OpenList’s https://api.oplist.org.',
        },
      },
    },
    AliyunDriveScan: {
      type: 'object',
      additionalProperties: false,
      required: ['qrCodeUrl', 'scan', 'expiresAt'],
      properties: {
        qrCodeUrl: {
          type: 'string',
          format: 'uri',
          description: 'The image of the code to scan with the Aliyun Drive app.',
        },
        scan: { type: 'string', description: 'The sealed scan, sent back to check it.' },
        expiresAt: { type: 'integer', description: 'When the scan stops being checked, in Unix milliseconds.' },
      },
    },
    AliyunDriveScanCheckInput: {
      type: 'object',
      additionalProperties: false,
      required: ['scan'],
      properties: { scan: { type: 'string', minLength: 1, maxLength: 8192 } },
    },
    AliyunDriveScanCheck: {
      type: 'object',
      additionalProperties: false,
      required: ['status'],
      properties: {
        status: { type: 'string', enum: ['waiting', 'scanned', 'authorized'] },
        authorization: {
          type: 'string',
          description: 'Once authorized, the sealed sign-in the storage form sends as `credentials.authorization`.',
        },
        account: { type: ['string', 'null'], description: 'Once authorized, the name of the Aliyun Drive account.' },
      },
    },
    StorageFolderListingInput: {
      type: 'object',
      additionalProperties: false,
      required: ['kind'],
      properties: {
        storageId: {
          type: 'string',
          format: 'uuid',
          description:
            'A saved storage whose sealed credentials list its folders; omit when credentials travel in the body.',
        },
        kind: { type: 'string', enum: FOLDER_STORAGE_KINDS },
        endpoint: { type: 'string', format: 'uri' },
        bucket: { type: 'string', maxLength: 255 },
        parent: {
          type: 'string',
          maxLength: 4096,
          description:
            'The folder to list: a folder id for Google Drive, a folder path for ZPan, OneDrive and Aliyun Drive.',
        },
        credentials: { $ref: '#/components/schemas/StorageCredentialsInput' },
      },
    },
    StorageFolderListing: {
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: {
        items: { type: 'array', items: { $ref: '#/components/schemas/StorageFolder' } },
        authorization: {
          type: 'string',
          description:
            'ZPan: the sealed authorization as it stands after this listing, since ZPan renews its refresh token. Replace the one the storage form holds with it.',
        },
      },
    },
    StorageTestInput: {
      type: 'object',
      additionalProperties: false,
      required: ['kind', 'credentials'],
      properties: {
        kind: { type: 'string', enum: STORAGE_KINDS },
        endpoint: { type: 'string', format: 'uri' },
        bucket: { type: 'string', maxLength: 255 },
        credentials: { $ref: '#/components/schemas/StorageCredentialsInput' },
      },
    },
    StorageTest: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'message'],
      properties: {
        status: { type: 'string', const: 'online' },
        message: { type: 'string' },
      },
    },
    StorageFolder: {
      type: 'object',
      additionalProperties: false,
      required: ['name', 'locator'],
      properties: {
        name: { type: 'string' },
        locator: {
          type: 'string',
          description:
            'What the folder is called in the storage: a folder id for Google Drive, a path for ZPan, OneDrive and Aliyun Drive.',
        },
      },
    },
    StorageHealth: {
      type: 'object',
      additionalProperties: false,
      required: ['status', 'message', 'checkedAt'],
      properties: {
        status: { type: 'string', enum: ['unknown', 'online', 'offline'] },
        message: nullableString,
        checkedAt: { type: ['integer', 'null'] },
      },
    },
    DownloadUploadPartGrant: {
      type: 'object',
      additionalProperties: false,
      required: ['partNumber', 'url', 'method', 'expiresAt'],
      properties: {
        partNumber: { type: 'integer', minimum: 1 },
        url: { type: 'string', format: 'uri' },
        method: { type: 'string', enum: ['PUT', 'POST'] },
        responseCheck: { type: 'string', const: 'xml-result-code' },
        expiresAt: { type: 'integer' },
        headers: { type: 'object', additionalProperties: { type: 'string' } },
        offset: { type: 'integer', minimum: 0 },
        length: { type: 'integer', minimum: 1 },
      },
    },
    DownloadUploadSession: {
      type: 'object',
      additionalProperties: false,
      required: [
        'id',
        'downloadId',
        'storageId',
        'objectKey',
        'fileName',
        'contentType',
        'fileIdx',
        'totalBytes',
        'partSizeBytes',
        'partCount',
        'status',
        'resultEtag',
        'expiresAt',
        'completedAt',
        'canceledAt',
        'createdAt',
        'updatedAt',
      ],
      properties: {
        id: { type: 'string', format: 'uuid' },
        downloadId: { type: 'string', format: 'uuid' },
        storageId: { type: 'string', format: 'uuid' },
        objectKey: { type: 'string' },
        fileName: { type: 'string' },
        contentType: nullableString,
        fileIdx: {
          type: ['integer', 'null'],
          minimum: 0,
          description: "The file's position in its torrent's info dictionary, when it comes from a torrent.",
        },
        totalBytes: { type: 'integer', minimum: 1 },
        partSizeBytes: { type: 'integer', minimum: 1 },
        partCount: { type: 'integer', minimum: 1 },
        status: { type: 'string', enum: ['open', 'completed', 'canceled'] },
        resultEtag: nullableString,
        expiresAt: { type: 'integer' },
        completedAt: { type: ['integer', 'null'] },
        canceledAt: { type: ['integer', 'null'] },
        createdAt: { type: 'integer' },
        updatedAt: { type: 'integer' },
        parts: { type: 'array', items: { $ref: '#/components/schemas/DownloadUploadPartGrant' } },
        uploadedParts: {
          type: 'array',
          description:
            'On a manifest replay for a node that lists `resume_parts`, the parts the storage already holds; the node sends only the others, and `parts` grants the first of them.',
          items: {
            type: 'object',
            required: ['partNumber', 'etag'],
            properties: { partNumber: { type: 'integer', minimum: 1 }, etag: { type: 'string' } },
          },
        },
        uploadMode: {
          type: 'string',
          enum: ['content_range', 'sequential'],
          description:
            'Present when the storage limits how the parts are sent. `content_range`: the storage takes the file as one resumable upload (Google Drive, OneDrive), and the bytes are sent in order to `uploadUrl` with `Content-Range`, never in parallel. `sequential`: the storage takes each part at its own grant URL but only in order (Aliyun Drive), so the parts are sent one at a time, in order.',
        },
        uploadUrl: { type: 'string', format: 'uri', description: 'The resumable upload URL, with `uploadMode`.' },
        partHashState: {
          type: 'string',
          enum: ['sha1'],
          description:
            "In the manifest's answer, on an open upload session whose storage needs the SHA-1 state of the bytes before each part after the first; the node sends one state per requested part in `sha1States`.",
        },
      },
    },
    DownloadManifestInput: {
      type: 'object',
      additionalProperties: false,
      required: ['files'],
      description:
        'Every file the agent downloaded. Airtrove decides which of them are archived and where each one goes in the storage.',
      properties: {
        files: {
          type: 'array',
          minItems: 1,
          maxItems: 10000,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['path', 'sizeBytes'],
            properties: {
              path: {
                type: 'string',
                minLength: 1,
                maxLength: 1024,
                description: "The file's path inside the download, with `/` separators.",
              },
              sizeBytes: { type: 'integer', minimum: 1 },
              fileIdx: {
                type: ['integer', 'null'],
                minimum: 0,
                description: "The file's position in its torrent's info dictionary (padding files included).",
              },
              tags: {
                type: 'object',
                additionalProperties: false,
                description:
                  "The tags the node read from the file's content. Airtrove identifies a file by them first; tags that do not validate are ignored.",
                properties: {
                  album: { type: 'string', minLength: 1, maxLength: 1024 },
                  albumArtist: { type: 'string', minLength: 1, maxLength: 1024 },
                  artist: { type: 'string', minLength: 1, maxLength: 1024 },
                  title: { type: 'string', minLength: 1, maxLength: 1024 },
                  discNumber: { type: 'integer', minimum: 1, maximum: 9999 },
                  trackNumber: { type: 'integer', minimum: 1, maximum: 9999 },
                },
              },
              durationMs: {
                type: 'integer',
                minimum: 1,
                description: "The file's playing time the node read from its content, in milliseconds.",
              },
              digests: { $ref: '#/components/schemas/UploadDigests' },
              contentHash: {
                type: 'object',
                additionalProperties: false,
                required: ['sha1', 'proof'],
                description:
                  'Sent with `uploadTicket`: the SHA-1 of the whole file and the base64 of the bytes the upload challenge selects, so a storage that already holds the content stores the file without its bytes.',
                properties: {
                  sha1: { type: 'string', pattern: '^[0-9a-fA-F]{40}$' },
                  proof: { type: 'string', maxLength: 18 },
                },
              },
            },
          },
        },
        partSizeBytes: { type: 'integer', minimum: 1, maximum: 104857600 },
        uploadModes: {
          type: 'array',
          maxItems: 16,
          items: { type: 'string', minLength: 1, maxLength: 64 },
          description:
            'The upload modes the node can follow. A storage that takes parts only in order refuses a node that does not list `sequential`, and resumes an unfinished file from the parts it holds only for a node that lists `resume_parts`.',
        },
        uploadTicket: {
          type: 'string',
          minLength: 1,
          maxLength: 8192,
          description: 'The `ticket` of the upload challenge the `contentHash` proofs answer.',
        },
      },
    },
    UploadDigests: {
      type: 'object',
      additionalProperties: false,
      description:
        'Lowercase hexadecimal hashes requested by the destination. Prefix lengths are 256 KiB for MD5 and 128 KiB for SHA-1. Hash the entire file if shorter.',
      properties: {
        md5: { type: 'string', pattern: '^[0-9a-f]{32}$' },
        sha1: { type: 'string', pattern: '^[0-9a-f]{40}$' },
        sha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
        gcid: { type: 'string', pattern: '^[0-9a-f]{40}$' },
        cid: {
          type: 'string',
          pattern: '^[0-9a-f]{40}$',
          deprecated: true,
          description: 'Sent by older download nodes. Accepted and ignored.',
        },
        prefixSha1: { type: 'string', pattern: '^[0-9a-f]{40}$' },
        prefixMd5: { type: 'string', pattern: '^[0-9a-f]{32}$' },
        partMd5: { type: 'array', minItems: 1, maxItems: 50000, items: { type: 'string', pattern: '^[0-9a-f]{32}$' } },
        partSizeBytes: { type: 'integer', minimum: 1, maximum: 104857600 },
        proof: {
          type: 'object',
          additionalProperties: false,
          required: ['key'],
          oneOf: [{ required: ['sha1'] }, { required: ['codes'] }],
          properties: {
            key: { type: 'string', minLength: 1, maxLength: 1024 },
            codes: {
              type: 'array',
              minItems: 2,
              maxItems: 2,
              items: { type: 'string', minLength: 4, maxLength: 12, format: 'byte' },
            },
            sha1: { type: 'string', pattern: '^[0-9a-f]{40}$' },
          },
        },
      },
    },
    UploadProofProblem: {
      type: 'object',
      required: ['type', 'title', 'status', 'proof'],
      properties: {
        type: { type: 'string', format: 'uri' },
        title: { type: 'string' },
        status: { type: 'integer', const: 409 },
        proof: {
          type: 'object',
          required: ['path', 'key', 'start', 'end'],
          description:
            'Only for an existing manifest entry. When secondStart is present, return two Base64 samples of up to eight bytes each from start and secondStart, stopping at EOF. Otherwise hash both boundary bytes and all bytes between them with SHA-1 and return the key with the digest.',
          properties: {
            path: { type: 'string' },
            key: { type: 'string' },
            start: { type: 'integer', minimum: 0 },
            end: { type: 'integer', minimum: 0 },
            secondStart: { type: 'integer', minimum: 0 },
          },
        },
      },
    },
    DownloadUploadChallenge: {
      type: 'object',
      required: ['challenge'],
      properties: {
        challenge: {
          type: ['object', 'null'],
          description:
            'Null when no proof is needed. Use the supplied algorithms, or for Aliyun Drive send SHA-1 and up to eight bytes starting at the hexadecimal seed modulo the file size.',
          properties: {
            algorithms: {
              type: 'array',
              minItems: 1,
              items: {
                type: 'string',
                enum: ['md5', 'sha1', 'sha256', 'prefixMd5', 'prefixSha1', 'partMd5', 'gcid'],
              },
            },
            partSizeBytes: { type: 'integer', minimum: 1 },
            seed: { type: 'string', pattern: '^[0-9a-f]{16}$' },
            ticket: { type: 'string', description: "Sent back as the manifest's `uploadTicket`." },
          },
        },
      },
    },
    DownloadManifest: {
      type: 'object',
      required: ['files'],
      properties: {
        files: {
          type: 'array',
          description:
            'The files Airtrove archives, each with the upload session opened at its storage path. The download completes once all of them are uploaded.',
          items: {
            type: 'object',
            required: ['sourcePath', 'upload'],
            properties: {
              sourcePath: { type: 'string', description: 'The path the agent reported for the file.' },
              upload: { $ref: '#/components/schemas/DownloadUploadSession' },
            },
          },
        },
      },
    },
    DownloadUploadPartGrantsInput: {
      type: 'object',
      additionalProperties: false,
      required: ['partNumbers'],
      properties: {
        partNumbers: { type: 'array', minItems: 1, maxItems: 50, items: { type: 'integer', minimum: 1 } },
      },
    },
    DownloadUploadPartGrants: {
      type: 'object',
      additionalProperties: false,
      required: ['uploadId', 'grants'],
      properties: {
        uploadId: { type: 'string', format: 'uuid' },
        grants: { type: 'array', items: { $ref: '#/components/schemas/DownloadUploadPartGrant' } },
      },
    },
    DownloadUploadCompletionInput: {
      type: 'object',
      additionalProperties: false,
      required: ['parts'],
      properties: {
        parts: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            additionalProperties: false,
            required: ['partNumber', 'etag'],
            properties: {
              partNumber: { type: 'integer', minimum: 1 },
              etag: { type: 'string', minLength: 1, maxLength: 256 },
            },
          },
        },
      },
    },
  }
}

function etagHeaders(includeLocation = false) {
  return {
    ...headers(),
    ...(includeLocation ? { Location: { $ref: '#/components/headers/Location' } } : {}),
    ETag: { $ref: '#/components/headers/ETag' },
    'Cache-Control': { $ref: '#/components/headers/CacheControl' },
  }
}

function requestCollectionPath() {
  return {
    get: {
      operationId: 'listRequests',
      summary: 'List requests: every request for administrators, only their own for everyone else',
      tags: ['requests'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        { name: 'status', in: 'query', required: false, schema: { type: 'string', enum: [...REQUEST_STATUSES] } },
        {
          name: 'group',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: [...REQUEST_LIST_GROUPS] },
          description:
            'active: pending or approved; attention: approved but waiting for a release or failed; following: followed seasons; authors: live follows of book authors.',
        },
        {
          name: 'requestedByUserId',
          in: 'query',
          required: false,
          schema: { type: 'string' },
          description: 'Only requests by this user. Non-administrators may only name themselves.',
        },
        { name: 'include', in: 'query', required: false, schema: { type: 'string', enum: ['download'] } },
        { $ref: '#/components/parameters/Page' },
        { $ref: '#/components/parameters/PageSize' },
      ],
      responses: { '200': success('#/components/schemas/RequestCollection'), ...errors },
    },
    post: {
      operationId: 'createRequest',
      summary: 'Request a film, a season of a series, a book, an album or a song',
      description:
        "A work has one open request, whoever made it: while one is pending or approved, another is refused with 409 request-already-open, whose openRequestId member names the open request. The work is marked on the requester's own list, wanted or liked, unless they already marked it. A member's weekly quota for the kind is enforced: beyond it the request is refused with 429 request-quota-exceeded, whose kind, limit and retryAt members say when another fits. The request is recorded before metadata is read in the background. If the item's source is turned off or does not have the id, the request becomes rejected with request-source-off or request-item-unknown in fulfilmentMessage and a reason in rejectionReason. An unknown id keeps the source's own message.",
      tags: ['requests'],
      security: sessionSecurity,
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/RequestInput' } } },
      },
      responses: {
        '201': { ...success('#/components/schemas/Request'), description: 'Request created' },
        ...errors,
      },
    },
  }
}

function requestItemPath() {
  const requestId = pathParameter('requestId', { type: 'string', format: 'uuid' })
  return {
    get: {
      operationId: 'getRequest',
      summary: 'Get a request',
      tags: ['requests'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        requestId,
        { name: 'include', in: 'query', required: false, schema: { type: 'string', enum: ['download'] } },
      ],
      responses: { '200': success('#/components/schemas/Request'), ...errors },
    },
    delete: {
      operationId: 'deleteRequest',
      summary: 'Withdraw your own open request, or remove your own fulfilled request',
      description:
        'An open request can be withdrawn before downloading or after its download stops. A request rejected because the metadata source is off or the id is unknown can also be withdrawn. A fulfilled request is removed from Requests alone: the media it brought into the library, its downloads and play state stay.',
      tags: ['requests'],
      security: sessionSecurity,
      parameters: [...parameters, requestId],
      responses: { '204': { description: 'Request withdrawn or removed', headers: headers() }, ...errors },
    },
  }
}

function requestDecisionPath(decision: 'approval' | 'rejection') {
  const approval = decision === 'approval'
  return {
    put: {
      operationId: approval ? 'replaceRequestApproval' : 'replaceRequestRejection',
      summary: approval ? 'Approve a pending request (administrators)' : 'Reject a pending request (administrators)',
      tags: ['requests'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('requestId', { type: 'string', format: 'uuid' })],
      ...(approval
        ? {}
        : {
            requestBody: {
              required: true,
              content: { 'application/json': { schema: { $ref: '#/components/schemas/RequestRejectionInput' } } },
            },
          }),
      responses: { '200': success('#/components/schemas/Request'), ...errors },
    },
  }
}

function requestFulfilmentPaths() {
  const requestId = pathParameter('requestId', { type: 'string', format: 'uuid' })
  const operation = (operationId: string, summary: string, extra: Record<string, unknown>) => ({
    operationId,
    summary,
    tags: ['requests'],
    security: sessionSecurity,
    parameters: [...parameters, requestId],
    ...extra,
  })
  return {
    '/requests/{requestId}/cancellation': {
      put: operation('replaceRequestCancellation', 'Cancel a downloading request: stop its download and withdraw it', {
        responses: { '204': { description: 'Request cancelled', headers: headers() }, ...errors },
      }),
    },
    '/request-policy': {
      get: operation(
        'getOwnRequestPolicy',
        'Read your own request policy: whether requests start at once and the weekly quota left',
        {
          parameters,
          responses: { '200': success('#/components/schemas/OwnRequestPolicy'), ...errors },
        },
      ),
    },
    '/requests/{requestId}/attempts': {
      get: operation('listRequestAttempts', 'List what was tried to bring in an approved request (administrators)', {
        responses: { '200': success('#/components/schemas/IngestAttemptCollection'), ...errors },
      }),
      post: operation(
        'createRequestAttempt',
        'Bring a hand-picked share release onto the chosen drive (administrators)',
        {
          description:
            "Runs only the chosen release onto the chosen drive, by the one action that drive can take it with: a transfer of a share of its own provider or an instant copy of another drive's share by its known digests. A failure is answered with its reason and never falls back to another release or drive.",
          parameters: [...parameters, requestId, { $ref: '#/components/parameters/IdempotencyKey' }],
          requestBody: { required: true, content: json({ $ref: '#/components/schemas/RequestAttemptInput' }) },
          responses: {
            ...errors,
            '201': {
              ...success('#/components/schemas/IngestAttempt'),
              description: 'Attempt run',
              headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
            },
            '409': {
              description: 'The attempt failed',
              headers: headers(),
              content: {
                'application/problem+json': { schema: { $ref: '#/components/schemas/IngestAttemptFailedProblem' } },
              },
            },
          },
        },
      ),
    },
    '/ingest-attempts': {
      post: {
        operationId: 'createIngestAttempt',
        summary:
          'Bring a share found by hand on a title page onto the chosen drive, without a request (administrators)',
        description:
          'Runs only the chosen release onto the chosen drive, by the one action that drive can take it with, and files the work into the library; a failure is answered with its reason and never falls back to another release or drive.',
        tags: ['downloads'],
        security: sessionSecurity,
        parameters: [...parameters, { $ref: '#/components/parameters/IdempotencyKey' }],
        requestBody: { required: true, content: json({ $ref: '#/components/schemas/IngestAttemptInput' }) },
        responses: {
          ...errors,
          '201': {
            ...success('#/components/schemas/IngestAttempt'),
            description: 'Attempt run',
            headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
          },
          '409': {
            description: 'The attempt failed',
            headers: headers(),
            content: {
              'application/problem+json': { schema: { $ref: '#/components/schemas/IngestAttemptFailedProblem' } },
            },
          },
        },
      },
    },
    '/ingest-attempts/{id}': {
      get: {
        operationId: 'getIngestAttempt',
        summary: 'Get a share brought in by hand (administrators)',
        tags: ['downloads'],
        security: sessionSecurity,
        parameters: [...parameters, pathParameter('id')],
        responses: { '200': success('#/components/schemas/IngestAttempt'), ...errors },
      },
    },
    '/ingest-destinations': {
      get: {
        operationId: 'listIngestDestinations',
        summary: 'List the drives a hand-picked release can go to and how each brings in a share (administrators)',
        tags: ['downloads'],
        security: sessionSecurity,
        parameters,
        responses: { '200': success('#/components/schemas/IngestDestinationCollection'), ...errors },
      },
    },
    '/requests/{requestId}/fulfilment': {
      delete: operation(
        'deleteRequestFulfilment',
        'Drop what a waiting request has found so far and search for it again now instead of at its next search',
        { responses: { '204': { description: 'Search started', headers: headers() }, ...errors } },
      ),
    },
  }
}

function mediaFilePath() {
  return {
    delete: {
      operationId: 'deleteMediaFile',
      summary: 'Take a file out of the library (administrators)',
      description:
        "Removes one file from the library. With storedObject=keep (the default) the stored object stays in its storage. With storedObject=delete the one stored object the entry records is deleted from its storage before the entry is removed; on drives with a trash the file goes to the trash, so its space may only come back once the trash is emptied. An object already missing from its storage is still a success, and a failed delete leaves the entry in place. An object another library entry of a storage at the same place also uses, a storage that is disabled or cannot delete a single file, or an object whose size does not match the entry answers 409. A work none of whose files is left leaves the web app's libraries and Jellyfin clients, and stays on members' lists as a work the library does not hold. A removed file is not filed again by the library's backfill.",
      tags: ['media-files'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        pathParameter('fileId', libraryFileId),
        {
          name: 'storedObject',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: ['keep', 'delete'], default: 'keep' },
          description:
            'keep leaves the stored object in its storage; delete removes the one stored object together with the library entry.',
        },
      ],
      responses: { '204': { description: 'The file left the library', headers: headers() }, ...errors },
    },
  }
}

function mediaFileCollectionPath() {
  const integerQuery = (name: string, description: string) => ({
    name,
    in: 'query',
    required: false,
    schema: { type: 'integer', minimum: 0 },
    description,
  })
  return {
    get: {
      operationId: 'listMediaFiles',
      summary: 'Query the media index by TMDB or IMDb id, with season and episode for a series (administrators)',
      tags: ['media-files'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        integerQuery('tmdbId', 'TMDB id of the film or series. Requires mediaType.'),
        {
          name: 'mediaType',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: [...MEDIA_FILE_MEDIA_TYPES] },
        },
        { name: 'imdbId', in: 'query', required: false, schema: { type: 'string', pattern: '^tt\\d{1,10}$' } },
        integerQuery('seasonNumber', 'Season of a series.'),
        integerQuery('episodeNumber', 'Episode of a series.'),
        { $ref: '#/components/parameters/Page' },
        { $ref: '#/components/parameters/PageSize' },
      ],
      responses: { '200': success('#/components/schemas/MediaFileCollection'), ...errors },
    },
  }
}

function mediaFileStreamPath() {
  const media = { schema: { type: 'string', format: 'binary' } }
  return {
    get: {
      operationId: 'getMediaFileStream',
      summary: 'Play a file of the media index',
      description:
        "Any signed-in member may play what the instance's drive holds. The response redirects to a short-lived link from the file's storage, or, for a storage without links, carries the file's bytes with HTTP Range support. A file its storage streams only as HLS answers with an HLS playlist whose every part is read through `/media-files/{fileId}/stream/hls/{part}`.",
      tags: ['availability'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        pathParameter('fileId', libraryFileId),
        { name: 'Range', in: 'header', required: false, schema: { type: 'string', pattern: '^bytes=\\d*-\\d*$' } },
      ],
      responses: {
        '200': {
          description: 'The whole file, or the HLS playlist of a file its storage streams only as HLS',
          headers: headers(),
          content: { 'video/*': media, [HLS_PLAYLIST]: hlsPlaylist },
        },
        '206': {
          description: 'The requested range',
          headers: { ...headers(), 'Content-Range': { schema: { type: 'string' } } },
          content: { 'video/*': media },
        },
        '302': {
          description: 'The file is read from its storage',
          headers: { ...headers(), Location: { schema: { type: 'string', format: 'uri' } } },
        },
        ...errors,
      },
    },
  }
}

const HLS_PLAYLIST = 'application/vnd.apple.mpegurl'
const hlsPlaylist = { schema: { type: 'string' } }
const hlsPart = pathParameter('part', { type: 'string', pattern: '^\\d{1,6}(\\.\\d{1,6}){0,3}$' })

function hlsPartResponses() {
  const media = { schema: { type: 'string', format: 'binary' } }
  return {
    '200': {
      description: 'A nested playlist, rewritten the same way, or the bytes of a segment or key',
      headers: headers(),
      content: { [HLS_PLAYLIST]: hlsPlaylist, 'application/octet-stream': media },
    },
    '206': {
      description: 'The requested range of a segment',
      headers: { ...headers(), 'Content-Range': { schema: { type: 'string' } } },
      content: { 'application/octet-stream': media },
    },
  }
}

function mediaFileStreamPartPath() {
  return {
    get: {
      operationId: 'getMediaFileStreamPart',
      summary: 'Read a part of a file streamed as HLS',
      description:
        "A part is a nested playlist, a key or a segment of the file's HLS stream, named by its place in the playlists the stream route serves. Airtrove reads it from the storage with the storage's own sign-in, which it never hands out, and asks the storage for a fresh link once the one it holds has expired.",
      tags: ['availability'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        pathParameter('fileId', libraryFileId),
        hlsPart,
        { name: 'Range', in: 'header', required: false, schema: { type: 'string', pattern: '^bytes=\\d*-\\d*$' } },
      ],
      responses: { ...hlsPartResponses(), ...errors },
    },
  }
}

function playPartPath() {
  return {
    get: {
      operationId: 'getPlayAddressPart',
      summary: 'Read a part of a play address streamed as HLS',
      description:
        "The signed ticket in the path is the credential, as for the play address itself. A part is a nested playlist, a key or a segment of the file's HLS stream.",
      tags: ['availability'],
      security: [],
      parameters: [
        ...parameters,
        pathParameter('ticket', { type: 'string', minLength: 1 }),
        hlsPart,
        { name: 'Range', in: 'header', required: false, schema: { type: 'string', pattern: '^bytes=\\d*-\\d*$' } },
      ],
      responses: { ...hlsPartResponses(), '404': { $ref: '#/components/responses/NotFound' }, ...publicErrors },
    },
  }
}

function libraryTrackStreamPath() {
  const media = { schema: { type: 'string', format: 'binary' } }
  return {
    get: {
      operationId: 'getLibraryTrackStream',
      summary: 'Play a song the drive holds',
      description:
        "Any signed-in member may play the library's music. The response redirects to a short-lived link from the file's storage, or, for a storage without links, carries the file's bytes with HTTP Range support.",
      tags: ['library'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        pathParameter('trackId', libraryFileId),
        { name: 'Range', in: 'header', required: false, schema: { type: 'string', pattern: '^bytes=\\d*-\\d*$' } },
      ],
      responses: {
        '200': { description: 'The whole file', headers: headers(), content: { 'audio/*': media } },
        '206': {
          description: 'The requested range',
          headers: { ...headers(), 'Content-Range': { schema: { type: 'string' } } },
          content: { 'audio/*': media },
        },
        '302': {
          description: 'The file is read from its storage',
          headers: { ...headers(), Location: { schema: { type: 'string', format: 'uri' } } },
        },
        ...errors,
      },
    },
    head: {
      operationId: 'headLibraryTrackStream',
      summary: 'Inspect a song the drive holds before playing it',
      tags: ['library'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('trackId', libraryFileId)],
      responses: {
        '200': { description: 'The file’s length and type', headers: headers() },
        '302': {
          description: 'The file is read from its storage',
          headers: { ...headers(), Location: { schema: { type: 'string', format: 'uri' } } },
        },
        ...errors,
      },
    },
  }
}

function bookFileContentPath() {
  const media = { schema: { type: 'string', format: 'binary' } }
  return {
    get: {
      operationId: 'getLibraryBookFileContent',
      summary: 'Read, play or download a file of a held book',
      description:
        "Any signed-in member may read and listen to the library's books; `download=1` asks for an attachment. The response redirects to a short-lived link from the file's storage, or, for a storage without links, carries the file's bytes with HTTP Range support.",
      tags: ['library'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        pathParameter('fileId', libraryFileId),
        { name: 'download', in: 'query', required: false, schema: { type: 'string', enum: ['1'] } },
        { name: 'Range', in: 'header', required: false, schema: { type: 'string', pattern: '^bytes=\\d*-\\d*$' } },
      ],
      responses: {
        '200': { description: 'The whole file', headers: headers(), content: { '*/*': media } },
        '206': {
          description: 'The requested range',
          headers: { ...headers(), 'Content-Range': { schema: { type: 'string' } } },
          content: { '*/*': media },
        },
        '302': {
          description: 'The file is read from its storage',
          headers: { ...headers(), Location: { schema: { type: 'string', format: 'uri' } } },
        },
        ...errors,
      },
    },
    head: {
      operationId: 'headLibraryBookFileContent',
      summary: 'Inspect a file of a held book before reading or playing it',
      tags: ['library'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('fileId', libraryFileId)],
      responses: {
        '200': { description: 'The file’s length and type', headers: headers() },
        '302': {
          description: 'The file is read from its storage',
          headers: { ...headers(), Location: { schema: { type: 'string', format: 'uri' } } },
        },
        ...errors,
      },
    },
  }
}

function playAddressPath() {
  return {
    post: {
      operationId: 'createPlayAddress',
      summary: 'Get a short-lived address of a file for an external player',
      description:
        'The address plays the file without the session (for IINA, VLC, Infuse and the like) until it expires; anyone holding it can play that file until then.',
      tags: ['availability'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('fileId', libraryFileId)],
      responses: { '201': success('#/components/schemas/PlayAddress'), ...errors },
    },
  }
}

function playlistCoverPath() {
  return {
    get: {
      operationId: 'getPlaylistCover',
      summary: "Read a playlist's cover",
      description:
        "The square cover drawn from the covers of a playlist's first four different entries, two by two, which is also the playlist's Primary image in Jellyfin clients. It needs no sign-in, as a Jellyfin client follows the redirect to it without its token, and it shows only covers. The file name changes with the covers it is drawn from, so a response is kept for good.",
      tags: ['library'],
      security: [],
      parameters: [
        ...parameters,
        pathParameter('playlistId', { type: 'string', minLength: 1, maxLength: 200 }),
        pathParameter('file', { type: 'string', pattern: '^[0-9a-f]{16}\\.jpg$' }),
      ],
      responses: {
        '200': {
          description: 'The cover',
          headers: headers(),
          content: { 'image/jpeg': { schema: { type: 'string', format: 'binary' } } },
        },
        '302': {
          description: 'The collage cannot be drawn now, so the first cover is shown for the hour',
          headers: { ...headers(), Location: { schema: { type: 'string', format: 'uri' } } },
        },
        '404': { $ref: '#/components/responses/NotFound' },
        ...publicErrors,
      },
    },
  }
}

function playPath(operationId: string) {
  const media = { schema: { type: 'string', format: 'binary' } }
  const named = operationId === 'getNamedPlayAddress'
  return {
    get: {
      operationId,
      summary: named ? 'Play a play address (the file name ends the path for players)' : 'Play a play address',
      description:
        'The signed ticket in the path is the credential: no cookie or token is needed. Redirects to a short-lived link from the storage, or carries the bytes with HTTP Range support. A file its storage streams only as HLS answers with an HLS playlist whose every part is read through `/play-addresses/{ticket}/hls/{part}`.',
      tags: ['availability'],
      security: [],
      parameters: [
        ...parameters,
        pathParameter('ticket', { type: 'string', minLength: 1 }),
        ...(named ? [pathParameter('fileName', { type: 'string', minLength: 1 })] : []),
        { name: 'Range', in: 'header', required: false, schema: { type: 'string', pattern: '^bytes=\\d*-\\d*$' } },
      ],
      responses: {
        '200': {
          description: 'The whole file, or the HLS playlist of a file its storage streams only as HLS',
          headers: headers(),
          content: { 'video/*': media, [HLS_PLAYLIST]: hlsPlaylist },
        },
        '206': {
          description: 'The requested range',
          headers: { ...headers(), 'Content-Range': { schema: { type: 'string' } } },
          content: { 'video/*': media },
        },
        '302': {
          description: 'The file is read from its storage',
          headers: { ...headers(), Location: { schema: { type: 'string', format: 'uri' } } },
        },
        '404': { $ref: '#/components/responses/NotFound' },
        ...publicErrors,
      },
    },
  }
}

function libraryTitlesPath() {
  return {
    get: {
      operationId: 'listLibraryTitles',
      summary: 'List every film and series the drive holds',
      description:
        "Any member may browse what the instance's drive holds. Each title appears once, with the built-in catalog's details when it has them. Anime is animation, apart from films and series.",
      tags: ['library'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        ...pageParameters(40, 100),
        queryParameter('language', { type: 'string', minLength: 2 }),
        {
          name: 'kind',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: [...LIBRARY_TITLE_KINDS], default: 'all' },
        },
        { name: 'genre', in: 'query', required: false, schema: { type: 'string', minLength: 1, maxLength: 100 } },
        {
          name: 'orderBy',
          in: 'query',
          required: false,
          schema: { type: 'string', enum: [...LIBRARY_TITLE_ORDERS], default: LIBRARY_TITLE_ORDER_BY.added },
        },
      ],
      responses: { '200': success('#/components/schemas/LibraryTitles'), ...errors },
    },
  }
}

function recentLibraryTitlesPath() {
  return {
    get: {
      operationId: 'listRecentLibraryTitles',
      summary: "The drive's newest additions",
      description:
        'Newest first. A series that gained episodes says which season and how many; one that arrived whole reads like a film, by when it was added.',
      tags: ['library'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        queryParameter('language', { type: 'string', minLength: 2 }),
        {
          name: 'limit',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 1, maximum: 40, default: 20 },
        },
      ],
      responses: { '200': success('#/components/schemas/RecentLibraryTitles'), ...errors },
    },
  }
}

function continueWatchingPath() {
  return {
    get: {
      operationId: 'listContinueWatching',
      summary: 'Films and episodes you stopped partway through',
      description:
        "From the built-in Jellyfin server's play state, which Jellyfin clients share; most recently played first. A series appears once, at the episode played last. Places under half a minute or past nine tenths are left out.",
      tags: ['playback'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        queryParameter('language', { type: 'string', minLength: 2 }),
        {
          name: 'limit',
          in: 'query',
          required: false,
          schema: { type: 'integer', minimum: 1, maximum: 40, default: 12 },
        },
      ],
      responses: { '200': success('#/components/schemas/ContinueWatching'), ...errors },
    },
  }
}

function titleAvailabilityPath() {
  return {
    get: {
      operationId: 'listTitleAvailability',
      summary: 'Whether films and series are in the drive, downloading or requested',
      description:
        "Answers up to 50 TMDB films and series in one call, in the order asked. `available` beats `downloading` (any member's download in flight), which beats `requested` (the caller's own open request). A download is `playable` while it streams when the caller started it, administers the instance, or requested what it fulfils.",
      tags: ['availability'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        {
          name: 'mediaKeys',
          in: 'query',
          required: true,
          description: 'Comma-separated media keys such as `tmdb:movie:550,tmdb:tv:1399`; at most 50.',
          schema: { type: 'string', minLength: 1 },
        },
      ],
      responses: {
        '200': success('#/components/schemas/TitleAvailabilityCollection'),
        ...errors,
      },
    },
  }
}

function seasonAvailabilityPath() {
  return {
    get: {
      operationId: 'getSeasonAvailability',
      summary: 'Where each episode of a season stands, and how to play it',
      description:
        'Lists the episodes with indexed files or a known place in an in-flight download; `otherEpisodes` is the state of every other episode. A season pack whose files the downloader has not reported yet counts for every episode.',
      tags: ['availability'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        pathParameter('tmdbId', { type: 'integer', minimum: 1 }),
        pathParameter('seasonNumber', { type: 'integer', minimum: 0 }),
      ],
      responses: { '200': success('#/components/schemas/SeasonAvailability'), ...errors },
    },
  }
}

function seriesPlaybackPath() {
  return {
    get: {
      operationId: 'getSeriesPlayback',
      summary: 'What you watched of a series, and where you go on',
      description:
        "The caller's place in every catalogued episode they started or watched, from the built-in Jellyfin server's play state that Jellyfin clients share, and the episode the series goes on with: the last one played when unfinished, else the first unwatched one after it.",
      tags: ['playback'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('tmdbId', { type: 'integer', minimum: 1 })],
      responses: { '200': success('#/components/schemas/SeriesPlayback'), ...errors },
    },
  }
}

function playbackPath(subject: 'Movie' | 'Episode', pathParameters: unknown[]) {
  return {
    get: {
      operationId: `get${subject}Playback`,
      summary: `Where you are in a ${subject === 'Movie' ? 'film' : 'episode'}`,
      description:
        "The caller's position and watched mark from the built-in Jellyfin server's play state, which Jellyfin clients share, with the opening and credits markers when the server has them. `tracked` is false for a title the server does not catalogue yet.",
      tags: ['playback'],
      security: sessionSecurity,
      parameters: [...parameters, ...pathParameters],
      responses: { '200': success('#/components/schemas/PlaybackState'), ...errors },
    },
    put: {
      operationId: `replace${subject}Playback`,
      summary: `Report where the web player is in a ${subject === 'Movie' ? 'film' : 'episode'}`,
      description:
        'Past nine tenths of its length the title counts as watched, as in Jellyfin, and the library marks it watched. A title the server does not catalogue yet keeps no progress.',
      tags: ['playback'],
      security: sessionSecurity,
      parameters: [...parameters, ...pathParameters],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/PlaybackReport' } } },
      },
      responses: { '200': success('#/components/schemas/PlaybackReportResult'), ...errors },
    },
  }
}

function fileSubtitlesPath() {
  return {
    get: {
      operationId: 'listFileSubtitles',
      summary: 'Subtitles stored next to a file of the media index',
      description: 'Only formats a browser can show once turned into WebVTT (SubRip, WebVTT, ASS/SSA) are listed.',
      tags: ['playback'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('fileId', libraryFileId)],
      responses: { '200': success('#/components/schemas/ExternalSubtitleCollection'), ...errors },
    },
  }
}

function embeddedTracksPath() {
  return {
    get: {
      operationId: 'listEmbeddedTracks',
      summary: 'The audio and subtitle tracks inside a file of the media index',
      description:
        'Read from the container header the first time they are asked for and kept with the file until it is filed again.',
      tags: ['playback'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('fileId', libraryFileId)],
      responses: { '200': success('#/components/schemas/EmbeddedTrackCollection'), ...errors },
    },
  }
}

function subtitleVttPath() {
  return {
    get: {
      operationId: 'getSubtitleVtt',
      summary: 'A stored subtitle as WebVTT',
      tags: ['playback'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('subtitleId', { type: 'string', minLength: 1 })],
      responses: {
        '200': {
          description: 'The subtitle',
          headers: headers(),
          content: { 'text/vtt': { schema: { type: 'string' } } },
        },
        ...errors,
      },
    },
  }
}

function playerPreferencesPath() {
  return {
    get: {
      operationId: 'getPlayerPreferences',
      summary: 'Your default player for Play on title pages',
      tags: ['playback'],
      security: sessionSecurity,
      parameters,
      responses: { '200': success('#/components/schemas/PlayerPreferences'), ...errors },
    },
    put: {
      operationId: 'replacePlayerPreferences',
      summary: 'Choose your default player',
      tags: ['playback'],
      security: sessionSecurity,
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/PlayerPreferences' } } },
      },
      responses: { '200': success('#/components/schemas/PlayerPreferences'), ...errors },
    },
  }
}

function memberMetadataPreferencesPath() {
  return {
    get: {
      operationId: 'getMemberMetadataPreferences',
      summary: 'Your own display language for titles',
      tags: ['configuration'],
      security: sessionSecurity,
      parameters,
      responses: { '200': success('#/components/schemas/MemberMetadataPreferences'), ...errors },
    },
    put: {
      operationId: 'replaceMemberMetadataPreferences',
      summary: 'Choose your own display language for titles',
      tags: ['configuration'],
      security: sessionSecurity,
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/MemberMetadataPreferences' } } },
      },
      responses: { '200': success('#/components/schemas/MemberMetadataPreferences'), ...errors },
    },
  }
}

function notificationPaths() {
  const admin = { tags: ['configuration'], security: sessionSecurity, 'x-local-role': 'admin' }
  const own = { tags: ['configuration'], security: sessionSecurity }
  const channelId = pathParameter('channelId', { type: 'string' })
  const testId = pathParameter('testId', { type: 'string', format: 'uuid' })
  const created = (description: string) => ({
    ...success('#/components/schemas/NotificationTest'),
    description,
    headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
  })
  const body = (schema: string, type = 'application/json') => ({
    required: true,
    content: { [type]: { schema: { $ref: `#/components/schemas/${schema}` } } },
  })
  return {
    '/notification-channels': {
      get: {
        ...admin,
        operationId: 'listNotificationChannels',
        summary: 'List the notification channels (administrators)',
        parameters,
        responses: { '200': success('#/components/schemas/NotificationChannelCollection'), ...errors },
      },
      post: {
        ...admin,
        operationId: 'createNotificationChannel',
        summary: 'Add a notification channel; it starts with the administrator events on (administrators)',
        parameters,
        requestBody: body('NotificationChannelInput'),
        responses: {
          '201': {
            ...success('#/components/schemas/NotificationChannel'),
            description: 'Channel added',
            headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
          },
          ...errors,
        },
      },
    },
    '/notification-channels/{channelId}': {
      get: {
        ...admin,
        operationId: 'getNotificationChannel',
        summary: 'Read a notification channel (administrators)',
        parameters: [...parameters, channelId],
        responses: { '200': success('#/components/schemas/NotificationChannel'), ...errors },
      },
      patch: {
        ...admin,
        operationId: 'updateNotificationChannel',
        summary: 'Change a notification channel with merge-patch (administrators)',
        parameters: [...parameters, channelId],
        requestBody: body('NotificationChannelPatch', 'application/merge-patch+json'),
        responses: { '200': success('#/components/schemas/NotificationChannel'), ...errors },
      },
      delete: {
        ...admin,
        operationId: 'deleteNotificationChannel',
        summary: 'Remove a notification channel (administrators)',
        parameters: [...parameters, channelId],
        responses: { '204': { description: 'Channel removed', headers: headers() }, ...errors },
      },
    },
    '/notification-channels/{channelId}/tests': {
      post: {
        ...admin,
        operationId: 'createNotificationChannelTest',
        summary: 'Send a test notification through a channel (administrators)',
        parameters: [...parameters, channelId],
        responses: { '201': created('Test sent; ok says whether the channel accepted it'), ...errors },
      },
    },
    '/notification-channels/{channelId}/tests/{testId}': {
      get: {
        ...admin,
        operationId: 'getNotificationChannelTest',
        summary: 'Read the outcome of a test sent through a channel (administrators)',
        parameters: [...parameters, channelId, testId],
        responses: { '200': success('#/components/schemas/NotificationTest'), ...errors },
      },
    },
    '/notification-channels/{channelId}/webhook-secret': {
      get: {
        ...admin,
        operationId: 'getNotificationWebhookSecret',
        summary: "Show a webhook channel's signing secret (administrators)",
        parameters: [...parameters, channelId],
        responses: { '200': success('#/components/schemas/NotificationWebhookSecret'), ...errors },
      },
    },
    '/notification-routes': {
      get: {
        ...admin,
        operationId: 'getNotificationRoutes',
        summary: 'Read which events go to which channels (administrators)',
        parameters,
        responses: { '200': success('#/components/schemas/NotificationRoutes'), ...errors },
      },
    },
    '/notification-routes/{event}/{target}': {
      put: {
        ...admin,
        operationId: 'replaceNotificationRoute',
        summary: 'Turn one event on or off for a channel or for the requester (administrators)',
        parameters: [
          ...parameters,
          pathParameter('event', { type: 'string', enum: [...NOTIFICATION_EVENTS] }),
          pathParameter('target', { type: 'string', description: 'A channel id, or "requester".' }),
        ],
        requestBody: body('NotificationRouteInput'),
        responses: { '200': success('#/components/schemas/NotificationRoutes'), ...errors },
      },
    },
    '/account/notification-channel': {
      get: {
        ...own,
        operationId: 'getMemberNotificationChannel',
        summary: 'Your own notification channel and the events you want on it',
        parameters,
        responses: { '200': success('#/components/schemas/MemberNotificationSettings'), ...errors },
      },
      put: {
        ...own,
        operationId: 'replaceMemberNotificationChannel',
        summary: 'Bind your own notification channel and choose its events',
        parameters,
        requestBody: body('MemberNotificationInput'),
        responses: { '200': success('#/components/schemas/MemberNotificationSettings'), ...errors },
      },
      delete: {
        ...own,
        operationId: 'deleteMemberNotificationChannel',
        summary: 'Unbind your own notification channel',
        parameters,
        responses: { '204': { description: 'Channel unbound', headers: headers() }, ...errors },
      },
    },
    '/account/notification-channel/tests': {
      post: {
        ...own,
        operationId: 'createMemberNotificationChannelTest',
        summary: 'Send a test notification to your own channel',
        parameters,
        responses: { '201': created('Test sent; ok says whether your channel accepted it'), ...errors },
      },
    },
    '/account/notification-channel/tests/{testId}': {
      get: {
        ...own,
        operationId: 'getMemberNotificationChannelTest',
        summary: 'Read the outcome of a test sent to your own channel',
        parameters: [...parameters, testId],
        responses: { '200': success('#/components/schemas/NotificationTest'), ...errors },
      },
    },
    '/account/notification-channel/webhook-secret': {
      get: {
        ...own,
        operationId: 'getMemberNotificationWebhookSecret',
        summary: 'Show the signing secret of your own webhook channel',
        parameters,
        responses: { '200': success('#/components/schemas/NotificationWebhookSecret'), ...errors },
      },
    },
    '/account/inbox/messages': {
      get: {
        ...own,
        operationId: 'listInboxMessages',
        summary: 'Read your inbox, newest first, with how many messages are unread',
        parameters: [
          ...parameters,
          { $ref: '#/components/parameters/Page' },
          { $ref: '#/components/parameters/PageSize' },
          queryParameter('language', { type: 'string', enum: [...NOTIFICATION_LANGUAGES], default: 'zh' }),
        ],
        responses: { '200': success('#/components/schemas/InboxPage'), ...errors },
      },
    },
    '/account/inbox/messages/{messageId}': {
      patch: {
        ...own,
        operationId: 'updateInboxMessage',
        summary: 'Mark one of your messages read, with merge-patch',
        parameters: [...parameters, pathParameter('messageId', { type: 'string' })],
        requestBody: body('InboxMessagePatch', 'application/merge-patch+json'),
        responses: { '204': { description: 'Message read', headers: headers() }, ...errors },
      },
    },
    '/account/inbox/read-marker': {
      put: {
        ...own,
        operationId: 'replaceInboxReadMarker',
        summary: 'Mark every message in your inbox read',
        parameters,
        responses: { '204': { description: 'Inbox read', headers: headers() }, ...errors },
      },
    },
  }
}

function subscriptionPaths() {
  const subjectKey = {
    name: 'subjectKey',
    in: 'path',
    required: true,
    description: 'The followed media key: `airmeta:artist:*`, `airmeta:author:*`, or `tmdb:tv:*`.',
    schema: { type: 'string', minLength: 1, maxLength: 300 },
  }
  const common = { tags: ['subscriptions'], security: sessionSecurity }
  const input = {
    required: true,
    content: { 'application/json': { schema: { $ref: '#/components/schemas/SubscriptionInput' } } },
  }
  return {
    '/subscriptions': {
      get: {
        ...common,
        operationId: 'listSubscriptions',
        summary: 'List what you follow, live follows first, with their new works',
        parameters: [
          ...parameters,
          {
            name: 'subject',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: [...SUBSCRIPTION_SUBJECTS] },
          },
          { $ref: '#/components/parameters/Page' },
          { $ref: '#/components/parameters/PageSizeLarge' },
        ],
        responses: { '200': success('#/components/schemas/SubscriptionCollection'), ...errors },
      },
    },
    '/subscriptions/{subjectKey}': {
      get: {
        ...common,
        operationId: 'getSubscription',
        summary: 'Read how you follow an artist, an author or a series; 404 when you do not follow it',
        parameters: [...parameters, subjectKey],
        responses: { '200': success('#/components/schemas/Subscription'), ...errors },
      },
      put: {
        ...common,
        operationId: 'replaceSubscription',
        summary: 'Follow an artist, an author or a series, or change how it is followed',
        parameters: [...parameters, subjectKey],
        requestBody: { ...input, required: false },
        responses: { '200': success('#/components/schemas/Subscription'), ...errors },
      },
      patch: {
        ...common,
        operationId: 'updateSubscription',
        summary: "Change a follow's mode, scope or formats",
        parameters: [...parameters, subjectKey],
        requestBody: {
          required: true,
          content: { 'application/merge-patch+json': { schema: { $ref: '#/components/schemas/SubscriptionInput' } } },
        },
        responses: { '200': success('#/components/schemas/Subscription'), ...errors },
      },
      delete: {
        ...common,
        operationId: 'deleteSubscription',
        summary: 'Stop following; the requests the follow made that have not started downloading are withdrawn',
        parameters: [...parameters, subjectKey],
        responses: { '204': { description: 'No longer followed', headers: headers() }, ...errors },
      },
    },
    '/subscriptions/{subjectKey}/seen-marker': {
      put: {
        ...common,
        operationId: 'replaceSubscriptionSeenMarker',
        summary: "Clear a follow's new works once you have looked at them",
        parameters: [...parameters, subjectKey],
        responses: { '204': { description: 'Its new works are no longer new', headers: headers() }, ...errors },
      },
    },
  }
}

function storageScanCollectionPath() {
  return {
    get: {
      operationId: 'listStorageScans',
      summary: 'List active scans first, newest first within each group (administrators)',
      tags: ['storage-scans'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        { $ref: '#/components/parameters/Page' },
        { $ref: '#/components/parameters/PageSize' },
      ],
      responses: { '200': success('#/components/schemas/StorageScanCollection'), ...errors },
    },
    post: {
      operationId: 'createStorageScan',
      summary: 'Scan a storage for media or return its active scan (administrators)',
      tags: ['storage-scans'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/StorageScanInput' } } },
      },
      responses: {
        '201': { ...success('#/components/schemas/StorageScan'), description: 'Storage scan queued' },
        ...errors,
      },
    },
  }
}

function storageScanItemPath() {
  return {
    delete: {
      operationId: 'deleteStorageScan',
      summary: 'Stop an active scan before removal of missing files (administrators)',
      tags: ['storage-scans'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [...parameters, pathParameter('scanId', { type: 'string', format: 'uuid' })],
      responses: {
        '204': { description: 'Cancellation requested. Files already filed remain available.', headers: headers() },
        ...errors,
      },
    },
    get: {
      operationId: 'getStorageScan',
      summary: 'Get a storage scan and its progress (administrators)',
      tags: ['storage-scans'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [...parameters, pathParameter('scanId', { type: 'string', format: 'uuid' })],
      responses: { '200': success('#/components/schemas/StorageScan'), ...errors },
    },
  }
}

function livePath() {
  return {
    get: {
      operationId: 'getLiveConnection',
      summary: 'Open the browser’s WebSocket for pushed changes',
      description:
        'The signed-in browser’s one connection. The server pushes JSON frames: `download.progress` carries a download’s new byte counts and speeds; `download.changed`, `request.changed`, `storage-scan.changed`, `downloader.changed` and `inbox.changed` say what to read again through the API (`storage-scan.changed` and `downloader.changed` reach administrators only). The browser sends only the text `ping`, answered with `pong`.',
      tags: ['downloads'],
      security: sessionSecurity,
      parameters: [...parameters],
      responses: {
        '101': { description: 'WebSocket session upgraded', headers: headers() },
        '200': { description: 'WebSocket upgrade established', headers: headers() },
        '426': problemResponse('WebSocket upgrade required'),
        ...errors,
      },
    },
  }
}

function downloadTaskPaths() {
  const admin = { tags: ['downloads'], security: sessionSecurity, 'x-local-role': 'admin' }
  return {
    '/node-tasks': {
      get: {
        ...admin,
        operationId: 'listNodeTasks',
        summary: 'List every user’s downloads, newest first, with group counts (administrators)',
        parameters: [
          ...parameters,
          {
            name: 'group',
            in: 'query',
            required: false,
            schema: { type: 'string', enum: ['active', 'queued', 'completed', 'failed'] },
            description: 'Running on a node, waiting to start, done, or stopped without finishing.',
          },
          {
            name: 'downloaderId',
            in: 'query',
            required: false,
            schema: { type: 'string', format: 'uuid' },
            description: 'One downloader only.',
          },
          {
            name: 'requesterId',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'Downloads one user asked for only.',
          },
          { $ref: '#/components/parameters/Page' },
          { $ref: '#/components/parameters/PageSize' },
        ],
        responses: { '200': success('#/components/schemas/AdminDownloadTaskPage'), ...errors },
      },
    },
    '/node-tasks/{downloadId}': {
      get: {
        ...admin,
        operationId: 'getNodeTask',
        summary: 'Get any user’s download with its torrent’s pieces and files and its storage (administrators)',
        parameters: [...parameters, pathParameter('downloadId', { type: 'string' })],
        responses: { '200': success('#/components/schemas/AdminDownloadTaskDetails'), ...errors },
      },
    },
  }
}

function storageScanFilePaths() {
  const admin = { tags: ['storage-scans'], security: sessionSecurity, 'x-local-role': 'admin' }
  const fileId = pathParameter('fileId', { type: 'string', format: 'uuid' })
  return {
    '/storage-scan-files': {
      get: {
        ...admin,
        operationId: 'listUnidentifiedFiles',
        description:
          'Only files with no reliable match are listed and counted. Failed lookups stay in the automatic retry queue.',
        summary: 'List media files awaiting manual matching, oldest first (administrators)',
        parameters: [
          ...parameters,
          {
            name: 'storageId',
            in: 'query',
            required: false,
            schema: { type: 'string' },
            description: 'One storage only.',
          },
          ...pageParameters(50, 100),
        ],
        responses: { '200': success('#/components/schemas/StorageScanFiles'), ...errors },
      },
    },
    '/storage-scan-files/{fileId}/candidates': {
      get: {
        ...admin,
        operationId: 'listScanFileCandidates',
        summary: "The system's guesses for an unidentified file, from a TMDB search for its name (administrators)",
        parameters: [...parameters, fileId],
        responses: { '200': success('#/components/schemas/StorageScanFileCandidates'), ...errors },
      },
    },
    '/storage-scan-files/{fileId}/match': {
      put: {
        ...admin,
        operationId: 'replaceStorageScanFileMatch',
        summary: 'Match an unidentified file to a TMDB title, adding it to the library (administrators)',
        parameters: [...parameters, fileId],
        requestBody: {
          required: true,
          content: { 'application/json': { schema: { $ref: '#/components/schemas/StorageScanFileMatchInput' } } },
        },
        responses: { '200': success('#/components/schemas/StorageScanFile'), ...errors },
      },
    },
    '/storage-scan-files/{fileId}/skip': {
      put: {
        ...admin,
        operationId: 'replaceStorageScanFileSkip',
        summary: 'Skip an unidentified file; later scans do not offer it again (administrators)',
        parameters: [...parameters, fileId],
        responses: { '200': success('#/components/schemas/StorageScanFile'), ...errors },
      },
    },
    '/storage-usage': {
      get: {
        ...admin,
        operationId: 'getStorageUsage',
        summary: 'How full each storage is by kind of content, and the library totals (administrators)',
        parameters,
        responses: { '200': success('#/components/schemas/StorageUsageReport'), ...errors },
      },
    },
  }
}

function storageCollectionPath() {
  return {
    get: {
      operationId: 'listStorages',
      summary: 'List storages (administrators) or the enabled storage choices (other users)',
      tags: ['configuration'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        { $ref: '#/components/parameters/Page' },
        { $ref: '#/components/parameters/PageSize' },
      ],
      responses: { '200': success('#/components/schemas/StorageCollection'), ...errors },
    },
    post: {
      operationId: 'createStorage',
      summary: 'Create a storage',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/StorageInput' } } },
      },
      responses: {
        '201': {
          ...success('#/components/schemas/Storage'),
          description: 'Storage created',
          headers: etagHeaders(true),
        },
        '204': { description: 'Storage created (minimal)', headers: etagHeaders(true) },
        ...errors,
      },
    },
  }
}

function storageItemPath() {
  return {
    get: {
      operationId: 'getStorage',
      summary: 'Get a storage (administrators) or an enabled storage choice (other users)',
      tags: ['configuration'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('storageId', { type: 'string', format: 'uuid' })],
      responses: {
        '200': { ...success('#/components/schemas/Storage'), headers: etagHeaders() },
        ...errors,
      },
    },
    patch: {
      operationId: 'updateStorage',
      summary: 'Update a storage with merge-patch and If-Match',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        pathParameter('storageId', { type: 'string', format: 'uuid' }),
        { $ref: '#/components/parameters/IfMatch' },
      ],
      requestBody: {
        required: true,
        content: { 'application/merge-patch+json': { schema: { $ref: '#/components/schemas/StoragePatch' } } },
      },
      responses: {
        '200': { ...success('#/components/schemas/Storage'), headers: etagHeaders() },
        '204': { description: 'Storage updated (minimal)', headers: etagHeaders() },
        '412': { $ref: '#/components/responses/PreconditionFailed' },
        '428': { $ref: '#/components/responses/PreconditionRequired' },
        ...errors,
      },
    },
    delete: {
      operationId: 'deleteStorage',
      summary: 'Soft-delete a storage',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [...parameters, pathParameter('storageId', { type: 'string', format: 'uuid' })],
      responses: {
        '204': { description: 'Storage deleted', headers: headers() },
        '412': { $ref: '#/components/responses/PreconditionFailed' },
        ...errors,
      },
    },
  }
}

function storageHealthPath() {
  return {
    get: {
      operationId: 'getStorageHealth',
      summary: 'Probe a storage connection',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [...parameters, pathParameter('storageId', { type: 'string', format: 'uuid' })],
      responses: { '200': success('#/components/schemas/StorageHealth'), ...errors },
    },
  }
}

const zpanAuthorizationPage = {
  description:
    'A page that posts `{ type: "zpan-authorization", endpoint, authorization }`, or `{ type, error }` when the authorization failed, to the window that opened it, on this site’s origin only, and closes',
  headers: headers(),
  content: { 'text/html': { schema: { type: 'string' } } },
}

function zpanAuthorizePath() {
  return {
    get: {
      operationId: 'getZpanAuthorization',
      summary: 'Start authorizing Airtrove in a ZPan',
      description:
        'Opened in a popup by the storage form. Registers Airtrove with the ZPan as an OAuth client, then redirects to its consent page, where the user picks one workspace (authorization code flow with PKCE).',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [...parameters, queryParameter('endpoint', { type: 'string', format: 'uri' }, true)],
      responses: {
        '200': {
          ...zpanAuthorizationPage,
          description: `${zpanAuthorizationPage.description}; only when the authorization could not start`,
        },
        '302': {
          description: 'The ZPan consent page',
          headers: {
            ...headers(),
            Location: { schema: { type: 'string', format: 'uri' } },
            'Set-Cookie': { schema: { type: 'string' }, description: 'The pending authorization, sealed.' },
          },
        },
        ...errors,
      },
    },
  }
}

function zpanCallbackPath() {
  return {
    get: {
      operationId: 'getZpanAuthorizationCallback',
      summary: 'Finish authorizing Airtrove in a ZPan',
      description: 'The OAuth redirect URI. Redeems the code and hands the sealed authorization to the storage form.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        queryParameter('code', { type: 'string' }),
        queryParameter('state', { type: 'string' }),
        queryParameter('error', { type: 'string' }),
        queryParameter('error_description', { type: 'string' }),
      ],
      responses: {
        '200': zpanAuthorizationPage,
        ...errors,
      },
    },
  }
}

const googleDriveAuthorizationPage = {
  description:
    'A page that posts `{ type: "google-drive-authorization", refreshToken, account }`, or `{ type, error }` when the authorization failed, to the window that opened it, on this site’s origin only, and closes',
  headers: headers(),
  content: { 'text/html': { schema: { type: 'string' } } },
}

function googleDriveAuthorizationCollectionPath() {
  return {
    post: {
      operationId: 'createGoogleDriveAuthorization',
      summary: 'Start authorizing a Google account for a Google Drive storage',
      description:
        'Called by the storage form before it opens the consent page in a popup. Starts the authorization code flow with PKCE for the caller’s own OAuth client, keeps it in a sealed cookie, and answers with the page the browser continues at.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/GoogleDriveAuthorizationInput' } } },
      },
      responses: {
        '201': {
          ...success('#/components/schemas/GoogleDriveAuthorization'),
          description: 'The authorization, which continues at the consent page in Location',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
      },
    },
  }
}

function googleDriveCallbackPath() {
  return {
    get: {
      operationId: 'getGoogleDriveAuthorizationCallback',
      summary: 'Finish authorizing a Google account for a Google Drive storage',
      description:
        'The OAuth redirect URI. Redeems the code for a refresh token and hands it to the storage form that started the authorization.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        queryParameter('code', { type: 'string' }),
        queryParameter('state', { type: 'string' }),
        queryParameter('error', { type: 'string' }),
        queryParameter('error_description', { type: 'string' }),
      ],
      responses: {
        '200': googleDriveAuthorizationPage,
        ...errors,
      },
    },
  }
}

const oneDriveAuthorizationPage = {
  description:
    'A page that posts `{ type: "onedrive-authorization", refreshToken, account }`, or `{ type, error }` when the authorization failed, to the window that opened it, on this site’s origin only, and closes',
  headers: headers(),
  content: { 'text/html': { schema: { type: 'string' } } },
}

const aliyunDriveAuthorizationPage = {
  description:
    'A page that posts `{ type: "aliyundrive-authorization", authorization, account }`, or `{ type, error }` when the authorization failed, to the window that opened it, on this site’s origin only, and closes. `authorization` is the sealed sign-in the storage form sends as `credentials.authorization`.',
  headers: headers(),
  content: { 'text/html': { schema: { type: 'string' } } },
}

function aliyunDriveAuthorizationCollectionPath() {
  return {
    post: {
      operationId: 'createAliyunDriveAuthorization',
      summary: 'Start authorizing an Aliyun Drive account for an Aliyun Drive storage',
      description:
        'Called by the storage form before it opens the consent page in a popup. Starts the authorization code flow for the caller’s own Aliyun Drive open platform app, keeps it in a sealed cookie, and answers with the page the browser continues at.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/AliyunDriveAuthorizationInput' } } },
      },
      responses: {
        '201': {
          ...success('#/components/schemas/AliyunDriveAuthorization'),
          description: 'The authorization, which continues at the consent page in Location',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
      },
    },
  }
}

function aliyunDriveCallbackPath() {
  return {
    get: {
      operationId: 'getAliyunDriveAuthorizationCallback',
      summary: 'Finish authorizing an Aliyun Drive account for an Aliyun Drive storage',
      description:
        'The OAuth redirect URI. Redeems the code and hands the storage form a sealed sign-in it cannot read, which the storage keeps when it is saved.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        queryParameter('code', { type: 'string' }),
        queryParameter('state', { type: 'string' }),
        queryParameter('error', { type: 'string' }),
        queryParameter('error_description', { type: 'string' }),
      ],
      responses: {
        '200': aliyunDriveAuthorizationPage,
        ...errors,
      },
    },
  }
}

function driveAuthorizationPath(check: boolean) {
  const schema = check ? 'DriveAuthorizationCheck' : 'DriveAuthorization'
  return {
    post: {
      operationId: check ? 'createDriveAuthorizationCheck' : 'createDriveAuthorization',
      summary: check
        ? 'Check whether the drive approved the sign-in'
        : 'Start authorization with 115, Baidu, Guangya or China Mobile Cloud Drive',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: `#/components/schemas/${schema}Input` } } },
      },
      responses: { [check ? '200' : '201']: success(`#/components/schemas/${schema}`), ...errors },
    },
  }
}

function aliyunDriveScanCollectionPath() {
  return {
    post: {
      operationId: 'createAliyunDriveScan',
      summary: 'Show a code that connects an Aliyun Drive account through an online API',
      description:
        'For a storage form without an Aliyun Drive open platform app of its own. Asks the online API for a code to scan with the Aliyun Drive app and answers with its image and the sealed scan to check.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/AliyunDriveScanInput' } } },
      },
      responses: {
        '201': { ...success('#/components/schemas/AliyunDriveScan'), description: 'The code to scan' },
        ...errors,
      },
    },
  }
}

function aliyunDriveScanCheckPath() {
  return {
    post: {
      operationId: 'createAliyunDriveScanCheck',
      summary: 'Check whether the code was scanned and confirmed',
      description:
        'Answers `waiting` or `scanned` until the account owner confirms in the Aliyun Drive app, then redeems the sign-in through the online API once and answers `authorized` with a sealed sign-in the storage form cannot read. A code that expired answers 422.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/AliyunDriveScanCheckInput' } } },
      },
      responses: {
        '200': success('#/components/schemas/AliyunDriveScanCheck'),
        ...errors,
      },
    },
  }
}

function oneDriveAuthorizationCollectionPath() {
  return {
    post: {
      operationId: 'createOneDriveAuthorization',
      summary: 'Start authorizing a Microsoft account for a OneDrive storage',
      description:
        'Called by the storage form before it opens the consent page in a popup. Starts the authorization code flow with PKCE for the caller’s own Microsoft OAuth app, keeps it in a sealed cookie, and answers with the page the browser continues at.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/OneDriveAuthorizationInput' } } },
      },
      responses: {
        '201': {
          ...success('#/components/schemas/OneDriveAuthorization'),
          description: 'The authorization, which continues at the consent page in Location',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
      },
    },
  }
}

function oneDriveCallbackPath() {
  return {
    get: {
      operationId: 'getOneDriveAuthorizationCallback',
      summary: 'Finish authorizing a Microsoft account for a OneDrive storage',
      description:
        'The OAuth redirect URI. Redeems the code for a refresh token and hands it to the storage form that started the authorization.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        queryParameter('code', { type: 'string' }),
        queryParameter('state', { type: 'string' }),
        queryParameter('error', { type: 'string' }),
        queryParameter('error_description', { type: 'string' }),
      ],
      responses: {
        '200': oneDriveAuthorizationPage,
        ...errors,
      },
    },
  }
}

function storageFolderListingPath() {
  return {
    post: {
      operationId: 'createStorageFolderListing',
      summary: 'List the folders of a drive, before or after its storage is saved',
      description:
        'The storage form browses the drive before the storage exists, and again after it is saved, so this read is a POST: new credentials travel in the body, never in a URL, while `storageId` names a saved storage whose sealed credentials are read on the server and never returned. Nothing is stored and no resource is created, which is why it answers 200 instead of 201. A saved storage is listed only at its own endpoint.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/StorageFolderListingInput' } } },
      },
      responses: { '200': success('#/components/schemas/StorageFolderListing'), ...errors },
    },
  }
}

function storageTestPath() {
  return {
    post: {
      operationId: 'createStorageTest',
      summary: 'Probe a storage connection with credentials the storage form has not saved',
      description:
        'The storage form checks the credentials before the storage exists, so this check is a POST: the credentials travel in the body, never in a URL. Nothing is stored and no resource is created, which is why it answers 200 instead of 201. A failed probe answers 502 with a problem naming what failed.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/StorageTestInput' } } },
      },
      responses: { '200': success('#/components/schemas/StorageTest'), ...errors },
    },
  }
}

function stremioAddonPath() {
  return {
    get: {
      operationId: 'getStremioAddon',
      summary: "Get the signed-in user's Stremio addon install link",
      description: 'The addon token is created on first use. Anyone with the link can use the addon as this user.',
      tags: ['stremio'],
      security: sessionSecurity,
      parameters,
      responses: { '200': success('#/components/schemas/StremioAddonInstall'), ...errors },
    },
  }
}

function stremioAddonTokensPath() {
  return {
    post: {
      operationId: 'createStremioAddonToken',
      summary: "Replace the signed-in user's Stremio addon token",
      description: 'Links with the previous token stop working at once.',
      tags: ['stremio'],
      security: sessionSecurity,
      parameters,
      responses: {
        '201': {
          ...success('#/components/schemas/StremioAddonInstall'),
          description: 'A new addon token was issued',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
      },
    },
  }
}

function stremioAddonTokenPath() {
  return {
    get: {
      operationId: 'getStremioAddonToken',
      summary: 'Read the install link of a Stremio addon token while it is the current one',
      description: 'A token replaced by a later one answers 404.',
      tags: ['stremio'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('tokenId', { type: 'string', format: 'uuid' })],
      responses: { '200': success('#/components/schemas/StremioAddonInstall'), ...errors },
    },
  }
}

function downloaderJoinCodesPath() {
  return {
    post: {
      operationId: 'createDownloaderJoinCode',
      summary: 'Issue a one-time join code for a downloader',
      description: 'The code is valid once, for 24 hours. Issuing a new code makes the unused ones stop working.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [...parameters, pathParameter('downloaderId', { type: 'string', format: 'uuid' })],
      responses: {
        '201': {
          ...success('#/components/schemas/DownloaderJoinCode'),
          description: 'Join code issued',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
      },
    },
  }
}

function downloaderJoinCodePath() {
  return {
    get: {
      operationId: 'getDownloaderJoinCode',
      summary: 'Read whether a join code is still unused',
      description: 'The code itself is shown only once, when it is issued.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        pathParameter('downloaderId', { type: 'string', format: 'uuid' }),
        pathParameter('codeId', { type: 'string', minLength: 1 }),
      ],
      responses: { '200': success('#/components/schemas/DownloaderJoinCodeStatus'), ...errors },
    },
  }
}

function downloaderNodePath() {
  return {
    get: {
      operationId: 'getDownloaderNode',
      summary: 'Read the node joined to a downloader with this key',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [
        ...parameters,
        pathParameter('downloaderId', { type: 'string', format: 'uuid' }),
        pathParameter('keyThumbprint', { type: 'string', minLength: 1, maxLength: 128 }),
      ],
      responses: { '200': success('#/components/schemas/DownloaderNode'), ...errors },
    },
  }
}

function instanceSettingsPath() {
  return {
    get: {
      operationId: 'getInstanceSettings',
      summary: 'Read the settings an administrator keeps for the instance',
      description:
        'The site origin and where it comes from, the mail sender, the Trakt app (its secret is never returned), music tagging and the Stremio stream limit.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '200': success('#/components/schemas/InstanceSettings'), ...errors },
    },
    patch: {
      operationId: 'updateInstanceSettings',
      summary: 'Change the settings an administrator keeps for the instance',
      description:
        'A JSON merge patch: a field left out is kept, null clears it. Passkeys are bound to the site origin’s host name, so changing the host leaves existing passkeys unusable.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/merge-patch+json': { schema: { $ref: '#/components/schemas/InstanceSettingsPatch' } } },
      },
      responses: {
        '200': success('#/components/schemas/InstanceSettings'),
        ...errors,
        '409': problemResponse('site-origin-from-environment: PUBLIC_APP_ORIGIN sets the origin'),
        '415': problemResponse('unsupported-media-type: PATCH requires application/merge-patch+json'),
        '422': problemResponse('invalid-instance-setting: a value is not valid'),
      },
    },
  }
}

function storageCookieCloudPath() {
  return {
    get: {
      operationId: 'getCookieCloud',
      summary: 'Read CookieCloud sync status and detected supported drives',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '200': success('#/components/schemas/CookieCloudSummary'), ...errors },
    },
    put: {
      operationId: 'replaceCookieCloud',
      summary: 'Save CookieCloud credentials and sync whitelisted drive sessions',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/CookieCloudInput' } } },
      },
      responses: {
        '200': success('#/components/schemas/CookieCloudSummary'),
        ...errors,
        '404': problemResponse('cookie-cloud-not-found: no data exists for that UUID'),
        '422': problemResponse('cookie-cloud-invalid: configuration or decryption failed'),
        '502': problemResponse('cookie-cloud-unavailable: the CookieCloud server could not be reached'),
      },
    },
    delete: {
      operationId: 'deleteCookieCloud',
      summary: 'Remove CookieCloud configuration and all synced drive sessions',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '204': { description: 'CookieCloud configuration removed.', headers: headers() }, ...errors },
    },
  }
}

function storageRoutingPath() {
  return {
    get: {
      operationId: 'getStorageRouting',
      summary: 'Read which storage each media kind routes downloads to',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '200': success('#/components/schemas/StorageRoutingDocument'), ...errors },
    },
    put: {
      operationId: 'replaceStorageRouting',
      summary: 'Set which storage each media kind routes downloads to',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/StorageRoutingDocument' } } },
      },
      responses: {
        '200': success('#/components/schemas/StorageRoutingDocument'),
        ...errors,
        '422': problemResponse('validation-error: a selected storage is unavailable'),
      },
    },
  }
}

function downloaderOrderPath() {
  return {
    get: {
      operationId: 'getDownloaderOrder',
      summary: 'Read the order automatic downloads try the downloaders in',
      description: 'Admin › Instance shows it beside the instance settings; acquisition keeps it (ADR 0025).',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '200': success('#/components/schemas/DownloaderOrder'), ...errors },
    },
    put: {
      operationId: 'replaceDownloaderOrder',
      summary: 'Change the order automatic downloads try the downloaders in',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/DownloaderOrderChange' } } },
      },
      responses: {
        '200': success('#/components/schemas/DownloaderOrder'),
        ...errors,
        '422': problemResponse('invalid-downloader-order: a downloader is listed twice'),
      },
    },
  }
}

function hashCacheSettingsPath() {
  const shared = { tags: ['configuration'], security: sessionSecurity, 'x-local-role': 'admin', parameters }
  const responses = {
    '200': success('#/components/schemas/HashCacheSettings'),
    ...errors,
    '409': problemResponse('account-required: the instance belongs to no cloud account'),
    '502': problemResponse('hash-cache-unavailable: the cloud could not be reached or refused the request'),
  }
  return {
    get: {
      operationId: 'getHashCacheSettings',
      summary: 'Read whether this instance reports to the shared hash cache, and its look-ups left',
      ...shared,
      responses,
    },
    patch: {
      operationId: 'updateHashCacheSettings',
      summary: 'Turn reporting to the shared hash cache on or off',
      description: 'While reporting is off the instance sends no hashes and looks none up.',
      ...shared,
      requestBody: {
        required: true,
        content: {
          'application/merge-patch+json': {
            schema: {
              type: 'object',
              additionalProperties: false,
              required: ['isReporting'],
              properties: { isReporting: { type: 'boolean' } },
            },
          },
        },
      },
      responses: {
        ...responses,
        '415': problemResponse('unsupported-media-type: PATCH requires application/merge-patch+json'),
      },
    },
  }
}

function licensePath() {
  return {
    get: {
      operationId: 'getLicense',
      summary: 'Read this instance’s license',
      description: 'The registration and license as of the last sync. The cloud is not called.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '200': success('#/components/schemas/License'), ...errors },
    },
  }
}

function licenseCertificateImagePath() {
  return {
    get: {
      operationId: 'getLicenseCertificateImage',
      summary: 'Read this instance’s synced license certificate image',
      description:
        'Returns the self-contained SVG certificate image issued by the cloud for the active license, cached locally and keyed by its SHA-256 ETag.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: {
        '200': {
          description: 'License certificate SVG image',
          headers: { ...headers(), ETag: { schema: { type: 'string' } } },
          content: { 'image/svg+xml': { schema: { type: 'string' } } },
        },
        '304': {
          description: 'Certificate image unchanged',
          headers: { ...headers(), ETag: { schema: { type: 'string' } } },
        },
        ...errors,
        '404': problemResponse('not-found: the instance has no synced license certificate image'),
        '502': problemResponse('license-sync-failed: the cloud could not be reached or refused the request'),
      },
    },
  }
}

function licenseSyncsPath() {
  return {
    post: {
      operationId: 'createLicenseSync',
      summary: 'Sync this instance’s license with the cloud',
      description:
        'Registers the instance key when needed, syncs the license, and provisions or ends the hosted downloader to match it. Returns the sync with the license it brought, which is then also at `/license`.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: {
        '201': {
          ...success('#/components/schemas/LicenseSync'),
          description: 'License synced',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
        '502': problemResponse('license-sync-failed: the cloud could not be reached or refused the request'),
      },
    },
  }
}

function licenseClaimsPath() {
  return {
    post: {
      operationId: 'createLicenseClaim',
      summary: 'Start connecting this instance to a cloud account',
      description:
        'Registers the instance key when needed and starts a claim in the cloud (ADR 0011). The administrator approves the returned code in the cloud; the next sync shows the account. An instance that already belongs to an account is synced and refused with `instance-claimed`.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: {
        '201': {
          ...success('#/components/schemas/LicenseClaim'),
          description: 'Claim started',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
        '409': problemResponse('instance-claimed: the instance already belongs to an account'),
        '502': problemResponse('license-sync-failed: the cloud could not be reached or refused the request'),
      },
    },
  }
}

function licenseSyncPath() {
  return {
    get: {
      operationId: 'getLicenseSync',
      summary: 'Read one sync of this instance’s license',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [...parameters, pathParameter('syncId', { type: 'string', format: 'uuid' })],
      responses: { '200': success('#/components/schemas/LicenseSync'), ...errors },
    },
  }
}

function licenseClaimPath() {
  return {
    get: {
      operationId: 'getLicenseClaim',
      summary: 'Read a claim of this instance while its code is unexpired',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters: [...parameters, pathParameter('claimId', { type: 'string', format: 'uuid' })],
      responses: { '200': success('#/components/schemas/LicenseClaim'), ...errors },
    },
  }
}

function editionPath() {
  return {
    get: {
      operationId: 'getEdition',
      summary: 'Read this instance’s edition and its usage',
      description:
        'The edition the verified rules name, the usage against the caps it sets, the editions above this one, the cloud account, the license’s details on any paid edition, and this month’s metered hosted-download traffic against the account’s allowance (ADR 0033). The rules are the certificate the cloud signs and the instance verifies; without one it falls back to what this build states. An action past a cap, or a Pro feature the rules do not grant, answers `403` with the problem type `pro-required` and a `limit` or `feature` member plus the `edition` that lifts it.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '200': success('#/components/schemas/Edition'), ...errors },
    },
  }
}

function onboardingPath() {
  return {
    get: {
      operationId: 'getOnboarding',
      summary: 'Read this instance’s onboarding setup progress',
      description:
        'Reports whether onboarding is still required while an indexer or a storage is missing, and the status of each of the three setup steps. The downloader is optional: its step reports whether one is set up and never keeps onboarding required.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '200': success('#/components/schemas/OnboardingStatus'), ...errors },
    },
  }
}

function versionPath() {
  return {
    get: {
      operationId: 'getVersion',
      summary: 'Read this instance’s version and whether a newer release is available',
      description:
        'Returns the build-time version and short commit of this instance alongside a cached check of the latest upstream GitHub release.',
      tags: ['configuration'],
      security: sessionSecurity,
      'x-local-role': 'admin',
      parameters,
      responses: { '200': success('#/components/schemas/InstanceVersion'), ...errors },
    },
  }
}

function downloaderJoinsPath() {
  return {
    post: {
      operationId: 'createDownloaderJoin',
      summary: 'Join a download node to the downloader of a join code',
      description:
        'Binds the proving node key to the downloader and consumes the code. A downloader has one node key: joining again replaces it and closes the old key’s sessions.',
      tags: ['configuration'],
      security: [{ nodeDpop: [] }],
      parameters: traceParameters,
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/DownloaderJoinInput' } } },
      },
      responses: {
        '201': {
          ...success('#/components/schemas/DownloaderJoin'),
          description: 'Node joined',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        '401': problemResponse('invalid-node-proof or invalid-join-code', 'node'),
        '403': problemResponse('downloader-disabled'),
        '409': problemResponse('downloader-changed'),
        '422': { $ref: '#/components/responses/ValidationError' },
        ...publicErrors,
      },
    },
  }
}

function downloaderSessionPath() {
  return {
    get: {
      operationId: 'getDownloaderSession',
      summary: 'Connect a download node WebSocket session to DownloaderHub',
      description: 'A DPoP proof by the key bound to the enabled downloader opens the session.',
      tags: ['configuration'],
      security: [{ nodeDpop: [] }],
      parameters: [...parameters, pathParameter('downloaderId', { type: 'string', format: 'uuid' })],
      responses: {
        '101': { description: 'WebSocket session upgraded', headers: headers() },
        '200': { description: 'WebSocket upgrade established', headers: headers() },
        '426': problemResponse('WebSocket upgrade required'),
        ...errors,
      },
    },
  }
}

function downloadManifestPath() {
  return {
    put: {
      operationId: 'replaceDownloadManifest',
      summary: 'Report the files of a download and open an upload session for each one Airtrove archives',
      description:
        'Airtrove keeps the media files, lays each out at its storage path and opens its upload session. Reporting the same files again returns the sessions already open.',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [...parameters, pathParameter('downloadId', { type: 'string', format: 'uuid' })],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/DownloadManifestInput' } } },
      },
      responses: {
        '200': success('#/components/schemas/DownloadManifest'),
        ...errors,
        '409': {
          ...problemResponse(
            'No files matched the work, or the drive requires an additional proof before it can accept the manifest.',
          ),
          content: {
            'application/problem+json': {
              schema: {
                oneOf: [
                  { $ref: '#/components/schemas/NoMatchingFilesProblem' },
                  { $ref: '#/components/schemas/UploadProofProblem' },
                ],
              },
            },
          },
        },
      },
    },
  }
}

function downloadUploadPartPath() {
  return {
    put: {
      operationId: 'replaceDownloadUploadPart',
      summary: 'Stream one authorized part to a drive requiring an account token',
      description:
        'Use the bearer in this part’s grant. The part number and Content-Length must match. The instance sends the bytes to the drive and returns the confirmed ETag.',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('uploadId', { type: 'string', format: 'uuid' }),
        pathParameter('partNumber', { type: 'integer', minimum: 1 }),
      ],
      requestBody: {
        required: true,
        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
      },
      responses: { '204': { description: 'Part accepted', headers: etagHeaders() }, ...errors },
    },
  }
}

function downloadUploadChallengesPath() {
  return {
    post: {
      operationId: 'createDownloadUploadChallenge',
      summary: 'Open a challenge that lets the node prove it holds the content of its files',
      description:
        'The node asks which hashes to include with each file before sending its manifest. The drive can then confirm a file without transferring its bytes.',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        {
          name: 'X-Airtrove-Upload-Digests',
          in: 'header',
          schema: { type: 'string', enum: ['1'] },
          description: 'The node can report drive-specific file hashes.',
        },
      ],
      responses: {
        '201': success('#/components/schemas/DownloadUploadChallenge'),
        ...errors,
      },
    },
  }
}

function downloadUploadItemPath() {
  return {
    get: {
      operationId: 'getDownloadUpload',
      summary: 'Get a download upload session',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('uploadId', { type: 'string', format: 'uuid' }),
      ],
      responses: {
        '200': { ...success('#/components/schemas/DownloadUploadSession'), headers: etagHeaders() },
        ...errors,
      },
    },
  }
}

function downloadUploadPartGrantsPath() {
  const uploadParameters = [
    ...parameters,
    pathParameter('downloadId', { type: 'string', format: 'uuid' }),
    pathParameter('uploadId', { type: 'string', format: 'uuid' }),
  ]
  return {
    get: {
      operationId: 'getDownloadUploadPartGrants',
      summary: 'Read presigned part upload URLs for an open upload session',
      description: 'Each read signs fresh URLs for the parts named in partNumbers.',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...uploadParameters,
        {
          name: 'partNumbers',
          in: 'query',
          required: true,
          description: 'Comma-separated part numbers, at most 50.',
          schema: { type: 'string', pattern: '^[1-9][0-9]{0,5}(,[1-9][0-9]{0,5}){0,49}$' },
        },
        {
          name: 'sha1States',
          in: 'query',
          required: false,
          description:
            'Comma-separated lowercase hex SHA-1 states (h0..h4, big-endian), one for each part number in the same order, for storages that require `partHashState`.',
          schema: { type: 'string', pattern: '^(?:[0-9a-f]{40})(?:,[0-9a-f]{40}){0,49}$' },
        },
      ],
      responses: { '200': success('#/components/schemas/DownloadUploadPartGrants'), ...errors },
    },
    post: {
      operationId: 'createDownloadUploadPartGrants',
      summary: 'Issue presigned part upload URLs for an open upload session',
      description:
        'Deprecated: kept for nodes released before getDownloadUploadPartGrants. Location names the equivalent read.',
      deprecated: true,
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('uploadId', { type: 'string', format: 'uuid' }),
      ],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/DownloadUploadPartGrantsInput' } } },
      },
      responses: {
        '201': {
          ...success('#/components/schemas/DownloadUploadPartGrants'),
          description: 'Part grants issued',
          headers: { ...headers(), Location: { $ref: '#/components/headers/Location' } },
        },
        ...errors,
      },
    },
  }
}

function downloadUploadCompletionPath() {
  return {
    get: {
      operationId: 'getDownloadUploadCompletion',
      summary: 'Read a completed upload session',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('uploadId', { type: 'string', format: 'uuid' }),
      ],
      responses: {
        '200': { ...success('#/components/schemas/DownloadUploadSession'), headers: etagHeaders() },
        ...errors,
      },
    },
    put: {
      operationId: 'replaceDownloadUploadCompletion',
      summary: 'Complete a multipart upload session and finalize the download',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('uploadId', { type: 'string', format: 'uuid' }),
      ],
      requestBody: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/DownloadUploadCompletionInput' } } },
      },
      responses: {
        '200': { ...success('#/components/schemas/DownloadUploadSession'), headers: etagHeaders(true) },
        '201': {
          ...success('#/components/schemas/DownloadUploadSession'),
          description: 'Upload completed',
          headers: etagHeaders(true),
        },
        ...errors,
      },
    },
  }
}

function downloadStreamPiecePath() {
  return {
    put: {
      operationId: 'replaceDownloadStreamPiece',
      summary: 'Store a verified torrent piece for streaming the download while it downloads',
      description:
        'The agent sends one whole piece, hash-checked against the torrent, with its exact Content-Length. Players waiting for the piece are woken once it is stored. Pieces are deleted when the download is archived, canceled or fails.',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('piece', { type: 'integer', minimum: 0 }),
      ],
      requestBody: {
        required: true,
        content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
      },
      responses: {
        '204': { description: 'Piece stored', headers: headers() },
        '411': problemResponse('Content-Length is missing'),
        '425': problemResponse('The download has not reported its pieces yet; retry'),
        ...errors,
      },
    },
  }
}

function downloadFileCollectionPath() {
  return {
    get: {
      operationId: 'listDownloadFiles',
      summary: 'List the playable video files of your download, or of one that fulfils your request',
      tags: ['downloads'],
      security: sessionSecurity,
      parameters: [...parameters, pathParameter('downloadId', { type: 'string', format: 'uuid' })],
      responses: { '200': success('#/components/schemas/DownloadFileCollection'), ...errors },
    },
  }
}

function downloadFileStreamPath() {
  const media = { schema: { type: 'string', format: 'binary' } }
  const content = { 'video/*': media, 'application/octet-stream': media }
  return {
    get: {
      operationId: 'getDownloadFileStream',
      summary: 'Play a file of your download, or of one that fulfils your request, while it downloads or once archived',
      description:
        'While a torrent download runs, the file is read from verified pieces with HTTP Range support; a part not downloaded yet is fetched first and waited for. Once the download is archived, the response redirects to a short-lived link of the archived file.',
      tags: ['downloads'],
      security: sessionSecurity,
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('fileIdx', { type: 'integer', minimum: 0 }),
        { name: 'Range', in: 'header', required: false, schema: { type: 'string', pattern: '^bytes=\\d*-\\d*$' } },
      ],
      responses: {
        '200': { description: 'The whole file', headers: headers(), content },
        '206': {
          description: 'The requested range',
          headers: { ...headers(), 'Content-Range': { schema: { type: 'string' } } },
          content,
        },
        '302': {
          description: 'The download is archived; the file is read from its storage',
          headers: { ...headers(), Location: { schema: { type: 'string', format: 'uri' } } },
        },
        '416': problemResponse('The range is outside the file'),
        '504': problemResponse('The downloader did not deliver the requested part in time'),
        ...errors,
      },
    },
  }
}

function downloadUploadCancellationPath() {
  return {
    get: {
      operationId: 'getDownloadUploadCancellation',
      summary: 'Read a canceled upload session',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('uploadId', { type: 'string', format: 'uuid' }),
      ],
      responses: {
        '200': { ...success('#/components/schemas/DownloadUploadSession'), headers: etagHeaders() },
        ...errors,
      },
    },
    put: {
      operationId: 'replaceDownloadUploadCancellation',
      summary: 'Cancel an open upload session and abort multipart upload',
      tags: ['downloads'],
      security: [{ uploadBearer: [] }],
      parameters: [
        ...parameters,
        pathParameter('downloadId', { type: 'string', format: 'uuid' }),
        pathParameter('uploadId', { type: 'string', format: 'uuid' }),
      ],
      responses: {
        '200': { ...success('#/components/schemas/DownloadUploadSession'), headers: etagHeaders(true) },
        '201': {
          ...success('#/components/schemas/DownloadUploadSession'),
          description: 'Upload canceled',
          headers: etagHeaders(true),
        },
        ...errors,
      },
    },
  }
}

function torrentProperties(nullableDateTime: Record<string, unknown>) {
  return {
    id: { type: 'string', pattern: '^torrent:[0-9a-f]{64}$' },
    mediaKey: {
      type: 'string',
      minLength: 1,
      description: 'Optional selected catalog association; not part of the torrent identity.',
    },
    expiresAt: { type: 'string', format: 'date-time' },
    title: { type: 'string' },
    size: { type: ['integer', 'null'], minimum: 0 },
    publishDate: nullableDateTime,
    quality: { $ref: '#/components/schemas/TorrentQuality' },
    availability: { $ref: '#/components/schemas/TorrentAvailability' },
    links: {
      type: 'object',
      additionalProperties: false,
      required: ['self'],
      properties: { self: { type: 'string', format: 'uri' } },
    },
  }
}

function torrentItemSchema() {
  return {
    oneOf: [{ $ref: '#/components/schemas/Torrent' }, { $ref: '#/components/schemas/TorrentFull' }],
  }
}

const SONG_TRACK_REQUIRED = [
  'mediaKey',
  'title',
  'artists',
  'album',
  'coverUrl',
  'durationSeconds',
  'held',
  'identity',
] as const

function songTrackProperties() {
  return {
    mediaKey: { type: 'string', description: "The song's address." },
    title: { type: 'string' },
    artists: { type: 'array', items: { type: 'string' } },
    album: {
      type: ['object', 'null'],
      additionalProperties: false,
      required: ['mediaKey', 'title'],
      properties: {
        mediaKey: {
          type: ['string', 'null'],
          description: "The album's AirMeta address, when the song is identified.",
        },
        title: { type: 'string' },
      },
    },
    coverUrl: { type: ['string', 'null'], format: 'uri' },
    durationSeconds: { type: ['integer', 'null'], minimum: 0 },
    held: { type: 'boolean', description: 'Whether the library holds the song itself.' },
    identity: {
      type: 'string',
      enum: ['matched', 'not_found', 'pending'],
      description:
        'Whether AirMeta has identified the song: matched to an AirMeta song, not_found when AirMeta knows no song for it, pending while it has not been asked or was busy.',
    },
  }
}

function playlistSummaryProperties() {
  return {
    id: { type: 'string' },
    name: { type: 'string' },
    media: {
      type: 'string',
      enum: [...PLAYLIST_MEDIA],
      description: 'Films and series, or songs: what the playlist holds.',
    },
    videoCount: { type: 'integer', minimum: 0 },
    audioCount: { type: 'integer', minimum: 0 },
    covers: { type: 'array', maxItems: 4, items: { type: 'string', format: 'uri' } },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
  }
}

function scanCandidate(kind: string, field: string, ref: string) {
  return {
    type: 'object',
    additionalProperties: false,
    required: ['kind', field, 'reason', 'best'],
    properties: {
      kind: { const: kind },
      [field]: { $ref: ref },
      reason: {
        type: 'string',
        enum: [...STORAGE_SCAN_CANDIDATE_REASONS],
        description:
          'The ISBN in its name, its title with its artist or author, its title with its year, its title, its year, or only the search found it.',
      },
      best: { type: 'boolean', description: 'The candidate the scan would have filed the file as.' },
    },
  }
}
