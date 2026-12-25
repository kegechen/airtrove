import { DOWNLOAD_FAILURE_CODES, DOWNLOAD_STAGES, DOWNLOAD_STATUSES } from '@shared/downloads'
import { JOB_KINDS, JOB_STATUSES } from '@shared/jobs'
import {
  METADATA_SOURCE_HEALTH_STATUSES,
  METADATA_SOURCE_PROVIDERS,
  METADATA_SOURCE_ROLES,
} from '@shared/metadata-sources'
import { SITE_SETTING_KEYS, USER_SETTING_KEYS } from '@shared/settings'
import {
  DOWNLOAD_UPLOAD_STATUSES,
  DOWNLOADER_KINDS,
  INDEXER_CHECK_KINDS,
  INDEXER_KINDS,
  SHARE_TRANSFER_STATUSES,
} from '@shared/types/acquisition'
import { HEALTH_STATUSES } from '@shared/types/common'
import { API_KEY_SCOPES, APP_PASSWORD_KINDS } from '@shared/types/identity'
import {
  BOOK_FORMATS,
  LYRICS_SOURCES,
  MUSIC_ARTWORK_STATUSES,
  STORAGE_SCAN_COLLECTION_TYPES,
  STORAGE_SCAN_FILE_REASONS,
  STORAGE_SCAN_FILE_STATUSES,
  STORAGE_SCAN_MATCH_KINDS,
  SUBTITLE_FORMATS,
  SUBTITLE_FOUND_IN,
  SUBTITLE_LANGUAGES,
  SUBTITLE_ORIGINS,
  SUBTITLE_SEARCH_STATUSES,
} from '@shared/types/library'
import { MEDIA_SOURCE_CONNECTIONS } from '@shared/types/metadata'
import {
  type MemberNotificationEvent,
  NOTIFICATION_CHANNEL_KINDS,
  NOTIFICATION_DELIVERY_STATUSES,
  NOTIFICATION_EVENTS,
  NOTIFICATION_LANGUAGES,
  type NotificationChannelConfig,
} from '@shared/types/notifications'
import { HOSTED_ATTACHMENT_STATUSES, HOSTED_QUEUE_REASONS } from '@shared/types/platform'
import { REQUEST_FULFILMENT_STATES, REQUEST_STATUSES } from '@shared/types/requests'
import { BOOK_ANNOTATION_COLORS } from '@shared/types/shelf'
import { STORAGE_KINDS } from '@shared/types/storage'
import type { ConnectorPlaylist, SubscriptionCheckResult } from '@shared/types/subscriptions'
import {
  AUTHOR_FOLLOW_FORMATS,
  CONNECTOR_LOGIN_PURPOSES,
  CONNECTOR_LOGIN_STATUSES,
  CONNECTOR_STATUSES,
  FILM_MATCH_SOURCES,
  IMPORT_LIST_FREQUENCIES,
  SUBSCRIPTION_ACTIONS,
  SUBSCRIPTION_ITEM_STATES,
  SUBSCRIPTION_SCOPES,
  SUBSCRIPTION_SOURCES,
} from '@shared/types/subscriptions'
import {
  customListItems as jfCustomListItems,
  customLists as jfCustomLists,
  libraries as jfLibraries,
  mediaFiles as jfMediaFiles,
  mediaItemExternalIds as jfMediaItemExternalIds,
  mediaItems as jfMediaItems,
  mediaSubtitles as jfMediaSubtitles,
  playbackHistory as jfPlaybackHistory,
  plugins as jfPlugins,
  userPlayback as jfUserPlayback,
  userPreferences as jfUserPreferences,
} from '@tftt/airfin-core/schema'
import { type Column, sql } from 'drizzle-orm'
import {
  type AnySQLiteColumn,
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from 'drizzle-orm/sqlite-core'

function oneOf(column: Column, values: readonly string[]) {
  return sql`${column} IN (${sql.raw(values.map((value) => `'${value}'`).join(', '))})`
}

export const user = sqliteTable(
  'users',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    email: text('email'),
    emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
    image: text('image'),
    role: text('role').default('user'),
    disabled: integer('disabled', { mode: 'boolean' }).notNull().default(false),
    banReason: text('ban_reason'),
    banExpires: integer('ban_expires', { mode: 'timestamp_ms' }),
    mustChangePassword: integer('must_change_password', { mode: 'boolean' }).notNull().default(false),
    removedAt: integer('removed_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [uniqueIndex('users_email_idx').on(table.email)],
)

export const session = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    token: text('token').notNull().unique(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    ipAddress: text('ip_address'),
    userAgent: text('user_agent'),
    impersonatedBy: text('impersonated_by'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [index('sessions_user_idx').on(table.userId)],
)

export const account = sqliteTable(
  'accounts',
  {
    id: text('id').primaryKey(),
    accountId: text('account_id').notNull(),
    providerId: text('provider_id').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    accessToken: text('access_token'),
    refreshToken: text('refresh_token'),
    idToken: text('id_token'),
    accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp_ms' }),
    refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp_ms' }),
    scope: text('scope'),
    password: text('password'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [index('accounts_user_idx').on(table.userId)],
)

export const verification = sqliteTable(
  'verifications',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull(),
    value: text('value').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (table) => [index('verifications_identifier_idx').on(table.identifier)],
)

export const passkey = sqliteTable(
  'passkeys',
  {
    id: text('id').primaryKey(),
    name: text('name'),
    publicKey: text('public_key').notNull(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    credentialID: text('credential_id').notNull(),
    counter: integer('counter').notNull(),
    deviceType: text('device_type').notNull(),
    backedUp: integer('backed_up', { mode: 'boolean' }).notNull(),
    transports: text('transports'),
    aaguid: text('aaguid'),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }),
  },
  (table) => [index('passkeys_user_idx').on(table.userId), index('passkeys_credential_idx').on(table.credentialID)],
)

export const userInvitations = sqliteTable(
  'user_invitations',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
    acceptedAt: integer('accepted_at', { mode: 'timestamp_ms' }),
    revokedAt: integer('revoked_at', { mode: 'timestamp_ms' }),
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
    updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
    deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
  },
  (table) => [
    uniqueIndex('user_invitations_token_idx').on(table.tokenHash).where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('user_invitations_live_user_idx')
      .on(table.userId)
      .where(sql`${table.deletedAt} IS NULL AND ${table.acceptedAt} IS NULL AND ${table.revokedAt} IS NULL`),
  ],
)

export const signInLockouts = sqliteTable('sign_in_lockouts', {
  email: text('email').primaryKey(),
  failures: integer('failures').notNull(),
  lockedUntil: integer('locked_until', { mode: 'timestamp_ms' }),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  deletedAt: integer('deleted_at', { mode: 'timestamp_ms' }),
})

export const siteSettings = sqliteTable(
  'site_settings',
  {
    key: text('key', { enum: SITE_SETTING_KEYS }).primaryKey(),
    value: text('value'),
    valueEncrypted: text('value_encrypted'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('site_settings_key_check', oneOf(table.key, SITE_SETTING_KEYS)),
    check('site_settings_value_check', sql`(${table.value} IS NULL) <> (${table.valueEncrypted} IS NULL)`),
  ],
)

export const userSettings = sqliteTable(
  'user_settings',
  {
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    key: text('key', { enum: USER_SETTING_KEYS }).notNull(),
    value: text('value').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.key] }),
    check('user_settings_key_check', oneOf(table.key, USER_SETTING_KEYS)),
  ],
)

export const jobs = sqliteTable(
  'jobs',
  {
    id: text('id').primaryKey(),
    kind: text('kind', { enum: JOB_KINDS }).notNull(),
    dedupeKey: text('dedupe_key'),
    payload: text('payload').notNull(),
    progress: text('progress'),
    status: text('status', { enum: JOB_STATUSES }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    runAfter: integer('run_after').notNull(),
    leaseOwner: text('lease_owner'),
    leaseExpiresAt: integer('lease_expires_at'),
    result: text('result'),
    error: text('error'),
    requestedByUserId: text('requested_by_user_id').references(() => user.id, { onDelete: 'set null' }),
    startedAt: integer('started_at'),
    finishedAt: integer('finished_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('jobs_kind_check', oneOf(table.kind, JOB_KINDS)),
    check('jobs_status_check', oneOf(table.status, JOB_STATUSES)),
    uniqueIndex('jobs_kind_key_unfinished_idx')
      .on(table.kind, table.dedupeKey)
      .where(sql`${table.status} IN ('queued', 'running') AND ${table.deletedAt} IS NULL`),
    index('jobs_kind_key_created_idx').on(table.kind, table.dedupeKey, table.createdAt),
    index('jobs_kind_created_idx').on(table.kind, table.createdAt),
    index('jobs_requester_idx').on(table.requestedByUserId),
  ],
)

export const leases = sqliteTable('leases', {
  key: text('key').primaryKey(),
  owner: text('owner').notNull(),
  expiresAt: integer('expires_at').notNull(),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
})

export const downloads = sqliteTable(
  'downloads',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    idempotencyKey: text('idempotency_key').notNull(),
    requestHash: text('request_hash').notNull(),
    resourceRef: text('resource_ref').notNull(),
    resourceKey: text('resource_key').notNull(),
    downloaderId: text('downloader_id')
      .notNull()
      .references(() => downloaders.id, { onDelete: 'restrict' }),
    storageId: text('storage_id').references(() => storages.id, { onDelete: 'restrict' }),
    infoHash: text('info_hash'),
    specJson: text('spec_json').notNull(),
    status: text('status', { enum: DOWNLOAD_STATUSES }).notNull(),
    stage: text('stage', { enum: DOWNLOAD_STAGES }),
    downloadedBytes: integer('downloaded_bytes').notNull().default(0),
    storageUploadedBytes: integer('storage_uploaded_bytes').notNull().default(0),
    totalBytes: integer('total_bytes'),
    downloadBps: integer('download_bps').notNull().default(0),
    storageUploadBps: integer('storage_upload_bps').notNull().default(0),
    connections: integer('connections'),
    seeders: integer('seeders'),
    resultObjectId: text('result_object_id'),
    resultName: text('result_name'),
    resultTargetFolder: text('result_target_folder'),
    error: text('error'),
    failureCode: text('failure_code', { enum: DOWNLOAD_FAILURE_CODES }),
    leftOutFilesJson: text('left_out_files_json').notNull().default('[]'),
    suspensionCreatedAt: integer('suspension_created_at'),
    cancellationCreatedAt: integer('cancellation_created_at'),
    downloaderNodeId: text('downloader_node_id').references(() => downloaderNodes.id, { onDelete: 'set null' }),
    queueReason: text('queue_reason', { enum: HOSTED_QUEUE_REASONS }),
    isAutoRouted: integer('is_auto_routed', { mode: 'boolean' }).notNull().default(false),
    requestId: text('request_id').references((): AnySQLiteColumn => requests.id, { onDelete: 'set null' }),
    forUserId: text('for_user_id').references(() => user.id, { onDelete: 'set null' }),
    indexerId: text('indexer_id').references((): AnySQLiteColumn => indexers.id, { onDelete: 'set null' }),
    completedAt: integer('completed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('downloads_status_check', oneOf(table.status, DOWNLOAD_STATUSES)),
    check('downloads_stage_check', sql`${table.stage} IS NULL OR ${oneOf(table.stage, DOWNLOAD_STAGES)}`),
    check(
      'downloads_failure_code_check',
      sql`${table.failureCode} IS NULL OR ${oneOf(table.failureCode, DOWNLOAD_FAILURE_CODES)}`,
    ),
    check(
      'downloads_queue_reason_check',
      sql`${table.queueReason} IS NULL OR ${oneOf(table.queueReason, HOSTED_QUEUE_REASONS)}`,
    ),
    uniqueIndex('downloads_user_idempotency_live_idx')
      .on(table.userId, table.idempotencyKey)
      .where(sql`${table.deletedAt} IS NULL`),
    index('downloads_user_created_idx').on(table.userId, table.createdAt),
    index('downloads_status_updated_idx').on(table.status, table.updatedAt),
    index('downloads_downloader_node_idx').on(table.downloaderNodeId).where(sql`${table.downloaderNodeId} IS NOT NULL`),
    index('downloads_for_user_idx').on(table.forUserId).where(sql`${table.forUserId} IS NOT NULL`),
    index('downloads_request_created_idx')
      .on(table.requestId, table.createdAt)
      .where(sql`${table.requestId} IS NOT NULL AND ${table.deletedAt} IS NULL`),
  ],
)

export const downloaders = sqliteTable(
  'downloaders',
  {
    id: text('id').primaryKey(),
    description: text('description'),
    kind: text('kind', { enum: DOWNLOADER_KINDS }).notNull(),
    endpoint: text('endpoint').notNull(),
    credentialsEncrypted: text('credentials_encrypted').notNull(),
    optionsJson: text('options_json').notNull().default('{}'),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
    healthStatus: text('health_status', { enum: HEALTH_STATUSES }).notNull().default('unknown'),
    healthMessage: text('health_message'),
    healthCheckedAt: integer('health_checked_at'),
    failedCheckCount: integer('failed_check_count').notNull().default(0),
    isFailureAlerted: integer('is_failure_alerted', { mode: 'boolean' }).notNull().default(false),
    attachmentId: text('attachment_id'),
    attachmentStatus: text('attachment_status', { enum: HOSTED_ATTACHMENT_STATUSES }),
    attachmentError: text('attachment_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('downloaders_kind_check', oneOf(table.kind, DOWNLOADER_KINDS)),
    check('downloaders_health_status_check', oneOf(table.healthStatus, HEALTH_STATUSES)),
    check(
      'downloaders_attachment_status_check',
      sql`${table.attachmentStatus} IS NULL OR ${oneOf(table.attachmentStatus, HOSTED_ATTACHMENT_STATUSES)}`,
    ),
    uniqueIndex('downloaders_hosted_kind_live_idx')
      .on(table.kind)
      .where(sql`${table.kind} = 'hosted' AND ${table.deletedAt} IS NULL`),
  ],
)

export const hostedDownloadUsages = sqliteTable('hosted_download_usages', {
  period: text('period').primaryKey(),
  downloadedBytes: integer('downloaded_bytes').notNull().default(0),
  uploadedBytes: integer('uploaded_bytes').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
})

export const downloaderNodes = sqliteTable(
  'downloader_nodes',
  {
    id: text('id').primaryKey(),
    downloaderId: text('downloader_id')
      .notNull()
      .references(() => downloaders.id, { onDelete: 'cascade' }),
    publicKeyJson: text('public_key_json').notNull(),
    keyThumbprint: text('key_thumbprint').notNull(),
    name: text('name'),
    agentVersion: text('agent_version'),
    agentCommit: text('agent_commit'),
    platform: text('platform'),
    capabilitiesJson: text('capabilities_json'),
    joinedAt: integer('joined_at').notNull(),
    lastSeenAt: integer('last_seen_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    uniqueIndex('downloader_nodes_downloader_key_live_idx')
      .on(table.downloaderId, table.keyThumbprint)
      .where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const downloaderJoinCodes = sqliteTable(
  'downloader_join_codes',
  {
    id: text('id').primaryKey(),
    downloaderId: text('downloader_id')
      .notNull()
      .references(() => downloaders.id, { onDelete: 'cascade' }),
    codeHash: text('code_hash').notNull(),
    expiresAt: integer('expires_at').notNull(),
    usedAt: integer('used_at'),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    uniqueIndex('downloader_join_codes_code_hash_live_idx').on(table.codeHash).where(sql`${table.deletedAt} IS NULL`),
    index('downloader_join_codes_downloader_unused_idx')
      .on(table.downloaderId)
      .where(sql`${table.usedAt} IS NULL AND ${table.revokedAt} IS NULL AND ${table.deletedAt} IS NULL`),
  ],
)

export const releaseSearches = sqliteTable(
  'release_searches',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    querySignature: text('query_signature').notNull(),
    itemsJson: text('items_json').notNull(),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    index('release_searches_user_expires_live_idx')
      .on(table.userId, table.expiresAt)
      .where(sql`${table.deletedAt} IS NULL`),
    index('release_searches_expires_idx').on(table.expiresAt),
  ],
)

export const indexers = sqliteTable(
  'indexers',
  {
    id: text('id').primaryKey(),
    description: text('description'),
    kind: text('kind', { enum: INDEXER_KINDS }).notNull(),
    endpoint: text('endpoint').notNull(),
    credentialsEncrypted: text('credentials_encrypted').notNull(),
    optionsJson: text('options_json').notNull().default('{}'),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
    priority: integer('priority').notNull().default(1),
    searchFailures: integer('search_failures').notNull().default(0),
    retryAt: integer('retry_at').notNull().default(0),
    healthStatus: text('health_status', { enum: HEALTH_STATUSES }).notNull().default('unknown'),
    healthMessage: text('health_message'),
    healthCheckedAt: integer('health_checked_at'),
    failedCheckCount: integer('failed_check_count').notNull().default(0),
    isFailureAlerted: integer('is_failure_alerted', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('indexers_kind_check', oneOf(table.kind, INDEXER_KINDS)),
    check('indexers_health_status_check', oneOf(table.healthStatus, HEALTH_STATUSES)),
  ],
)

export const indexerChecks = sqliteTable(
  'indexer_checks',
  {
    id: text('id').primaryKey(),
    indexerId: text('indexer_id')
      .notNull()
      .references(() => indexers.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: INDEXER_CHECK_KINDS }).notNull(),
    checkedAt: integer('checked_at').notNull(),
    isOk: integer('is_ok', { mode: 'boolean' }).notNull(),
    latencyMs: integer('latency_ms').notNull(),
    resultCount: integer('result_count'),
    message: text('message'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('indexer_checks_kind_check', oneOf(table.kind, INDEXER_CHECK_KINDS)),
    index('indexer_checks_indexer_checked_idx').on(table.indexerId, table.checkedAt),
    index('indexer_checks_checked_idx').on(table.checkedAt),
  ],
)

export const metadataSources = sqliteTable(
  'metadata_sources',
  {
    id: text('id').primaryKey(),
    provider: text('provider', { enum: METADATA_SOURCE_PROVIDERS }).notNull(),
    role: text('role', { enum: METADATA_SOURCE_ROLES }).notNull(),
    connection: text('connection', { enum: MEDIA_SOURCE_CONNECTIONS }),
    description: text('description'),
    credentialsEncrypted: text('credentials_encrypted'),
    options: text('options', { mode: 'json' }).$type<Record<string, string>>().notNull(),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull(),
    healthStatus: text('health_status', { enum: METADATA_SOURCE_HEALTH_STATUSES }).notNull().default('unknown'),
    healthMessage: text('health_message'),
    healthCheckedAt: integer('health_checked_at'),
    healthRetryAt: integer('health_retry_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('metadata_sources_provider_check', oneOf(table.provider, METADATA_SOURCE_PROVIDERS)),
    check('metadata_sources_role_check', oneOf(table.role, METADATA_SOURCE_ROLES)),
    check(
      'metadata_sources_connection_check',
      sql`(${table.role} = 'primary') = (${table.connection} IS NOT NULL) AND (${table.connection} IS NULL OR ${oneOf(table.connection, MEDIA_SOURCE_CONNECTIONS)})`,
    ),
    check('metadata_sources_health_status_check', oneOf(table.healthStatus, METADATA_SOURCE_HEALTH_STATUSES)),
    uniqueIndex('metadata_sources_single_live_idx')
      .on(table.role, table.provider)
      .where(sql`${table.role} <> 'primary' AND ${table.deletedAt} IS NULL`),
    index('metadata_sources_primary_live_idx')
      .on(table.provider, table.createdAt)
      .where(sql`${table.role} = 'primary' AND ${table.deletedAt} IS NULL`),
  ],
)

export const connectors = sqliteTable(
  'connectors',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    externalAccountId: text('external_account_id').notNull(),
    displayName: text('display_name').notNull().default(''),
    avatarUrl: text('avatar_url'),
    settingsJson: text('settings_json').notNull().default('{}'),
    credentialsEncrypted: text('credentials_encrypted'),
    status: text('status', { enum: CONNECTOR_STATUSES }).notNull().default('connected'),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
    lastSyncedAt: integer('last_synced_at'),
    lastError: text('last_error'),
    lastResultJson: text('last_result_json'),
    playlists: text('playlists', { mode: 'json' }).$type<ConnectorPlaylist[]>().notNull().default(sql`'[]'`),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('connectors_status_check', oneOf(table.status, CONNECTOR_STATUSES)),
    uniqueIndex('connectors_user_kind_live_idx').on(table.userId, table.kind).where(sql`${table.deletedAt} IS NULL`),
  ],
)

export const connectorLoginAttempts = sqliteTable(
  'connector_login_attempts',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    purpose: text('purpose', { enum: CONNECTOR_LOGIN_PURPOSES }).notNull().default('connector'),
    method: text('method').notNull(),
    stateEncrypted: text('state_encrypted'),
    challengeJson: text('challenge_json'),
    responseHash: text('response_hash'),
    responseSubmittedAt: integer('response_submitted_at'),
    status: text('status', { enum: CONNECTOR_LOGIN_STATUSES }).notNull().default('pending'),
    expiresAt: integer('expires_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('connector_login_attempts_purpose_check', oneOf(table.purpose, CONNECTOR_LOGIN_PURPOSES)),
    check('connector_login_attempts_status_check', oneOf(table.status, CONNECTOR_LOGIN_STATUSES)),
    index('connector_login_attempts_user_idx').on(table.userId),
  ],
)

export const storages = sqliteTable(
  'storages',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    kind: text('kind', { enum: STORAGE_KINDS }).notNull(),
    endpoint: text('endpoint').notNull(),
    bucket: text('bucket').notNull(),
    region: text('region').notNull().default('auto'),
    prefix: text('prefix'),
    capacityBytes: integer('capacity_bytes'),
    credentialsEncrypted: text('credentials_encrypted').notNull(),
    optionsJson: text('options_json').notNull().default('{}'),
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    isEnabled: integer('is_enabled', { mode: 'boolean' }).notNull().default(true),
    healthStatus: text('health_status', { enum: HEALTH_STATUSES }).notNull().default('unknown'),
    healthMessage: text('health_message'),
    healthCheckedAt: integer('health_checked_at'),
    failedCheckCount: integer('failed_check_count').notNull().default(0),
    isFailureAlerted: integer('is_failure_alerted', { mode: 'boolean' }).notNull().default(false),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('storages_kind_check', oneOf(table.kind, STORAGE_KINDS)),
    check('storages_health_status_check', oneOf(table.healthStatus, HEALTH_STATUSES)),
    index('storages_created_live_idx').on(table.createdAt).where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('storages_default_live_idx')
      .on(table.isDefault)
      .where(sql`${table.isDefault} = 1 AND ${table.deletedAt} IS NULL`),
  ],
)

export const downloadUploads = sqliteTable(
  'download_uploads',
  {
    id: text('id').primaryKey(),
    downloadId: text('download_id')
      .notNull()
      .references(() => downloads.id, { onDelete: 'cascade' }),
    storageId: text('storage_id')
      .notNull()
      .references(() => storages.id, { onDelete: 'restrict' }),
    idempotencyKey: text('idempotency_key'),
    requestHash: text('request_hash'),
    objectKey: text('object_key').notNull(),
    fileName: text('file_name').notNull(),
    contentType: text('content_type'),
    fileIdx: integer('file_idx'),
    fileCount: integer('file_count').notNull(),
    totalBytes: integer('total_bytes').notNull(),
    partSizeBytes: integer('part_size_bytes').notNull(),
    partCount: integer('part_count').notNull(),
    providerUploadId: text('provider_upload_id').notNull(),
    status: text('status', { enum: DOWNLOAD_UPLOAD_STATUSES }).notNull(),
    completedPartsJson: text('completed_parts_json').notNull().default('[]'),
    resultEtag: text('result_etag'),
    expiresAt: integer('expires_at').notNull(),
    completedAt: integer('completed_at'),
    canceledAt: integer('canceled_at'),
    filingRetryAt: integer('filing_retry_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('download_uploads_status_check', oneOf(table.status, DOWNLOAD_UPLOAD_STATUSES)),
    index('download_uploads_download_created_live_idx')
      .on(table.downloadId, table.createdAt)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('download_uploads_download_idempotency_live_idx')
      .on(table.downloadId, table.idempotencyKey)
      .where(sql`${table.idempotencyKey} IS NOT NULL AND ${table.deletedAt} IS NULL`),
  ],
)

export const requests = sqliteTable(
  'requests',
  {
    id: text('id').primaryKey(),
    requestedByUserId: text('requested_by_user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    itemId: text('item_id').references(() => jfMediaItems.id, { onDelete: 'cascade' }),
    workKey: text('work_key'),
    mediaKey: text('media_key'),
    seasonNumber: integer('season_number'),
    bookFormat: text('book_format', { enum: BOOK_FORMATS }),
    markOnDescribe: integer('mark_on_describe', { mode: 'boolean' }).notNull().default(false),
    status: text('status', { enum: REQUEST_STATUSES }).notNull(),
    rejectionReason: text('rejection_reason'),
    subscriptionId: text('subscription_id').references(() => subscriptions.id, { onDelete: 'set null' }),
    sourceTrackId: text('source_track_id').references(() => jfMediaItems.id, { onDelete: 'set null' }),
    fulfilment: text('fulfilment', { enum: REQUEST_FULFILMENT_STATES }),
    fulfilmentMessage: text('fulfilment_message'),
    fulfilmentFound: integer('fulfilment_found'),
    fulfilmentRejectionsJson: text('fulfilment_rejections_json'),
    lastSearchedAt: integer('last_searched_at'),
    nextSearchAt: integer('next_search_at'),
    nextAirDate: text('next_air_date'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('requests_status_check', oneOf(table.status, REQUEST_STATUSES)),
    check(
      'requests_fulfilment_check',
      sql`${table.fulfilment} IS NULL OR ${oneOf(table.fulfilment, REQUEST_FULFILMENT_STATES)}`,
    ),
    check(
      'requests_item_or_work_check',
      sql`${table.itemId} IS NOT NULL OR (${table.workKey} IS NOT NULL AND ${table.mediaKey} IS NOT NULL)`,
    ),
    check('requests_book_format_check', sql`${table.bookFormat} IS NULL OR ${oneOf(table.bookFormat, BOOK_FORMATS)}`),
    uniqueIndex('requests_item_open_idx')
      .on(table.itemId)
      .where(sql`${table.status} IN ('pending', 'approved') AND ${table.deletedAt} IS NULL`),
    uniqueIndex('requests_undescribed_open_idx')
      .on(table.workKey)
      .where(
        sql`${table.itemId} IS NULL AND ${table.status} IN ('pending', 'approved') AND ${table.deletedAt} IS NULL`,
      ),
    index('requests_subscription_idx').on(table.subscriptionId).where(sql`${table.subscriptionId} IS NOT NULL`),
    index('requests_requester_created_live_idx')
      .on(table.requestedByUserId, table.createdAt)
      .where(sql`${table.deletedAt} IS NULL`),
    index('requests_created_live_idx').on(table.createdAt).where(sql`${table.deletedAt} IS NULL`),
    index('requests_next_search_live_idx')
      .on(table.nextSearchAt)
      .where(sql`${table.nextSearchAt} IS NOT NULL AND ${table.deletedAt} IS NULL`),
  ],
)

export const mediaItemArtworkChecks = sqliteTable(
  'media_item_artwork_checks',
  {
    itemId: text('item_id')
      .primaryKey()
      .references(() => jfMediaItems.id, { onDelete: 'cascade' }),
    airmetaId: text('airmeta_id').notNull(),
    status: text('status', { enum: MUSIC_ARTWORK_STATUSES }).notNull(),
    nextCheckAt: integer('next_check_at').notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [check('media_item_artwork_checks_status_check', oneOf(table.status, MUSIC_ARTWORK_STATUSES))],
)

export const mediaFileRevisions = sqliteTable('media_file_revisions', {
  fileId: text('file_id')
    .primaryKey()
    .references(() => jfMediaFiles.id, { onDelete: 'cascade' }),
  revision: text('revision'),
  createdAt: integer('created_at').notNull(),
  updatedAt: integer('updated_at').notNull(),
  deletedAt: integer('deleted_at'),
})

export const fetchedSubtitles = sqliteTable(
  'fetched_subtitles',
  {
    id: text('id').primaryKey(),
    fileId: text('file_id')
      .notNull()
      .references(() => jfMediaFiles.id, { onDelete: 'cascade' }),
    language: text('language', { enum: SUBTITLE_LANGUAGES }).notNull(),
    isBilingual: integer('is_bilingual', { mode: 'boolean' }).notNull().default(false),
    origin: text('origin', { enum: SUBTITLE_ORIGINS }).notNull(),
    sourceRef: text('source_ref'),
    releaseName: text('release_name'),
    format: text('format', { enum: SUBTITLE_FORMATS }).notNull(),
    content: text('content').notNull(),
    syncScale: real('sync_scale'),
    syncOffsetMs: integer('sync_offset_ms'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('fetched_subtitles_language_check', oneOf(table.language, SUBTITLE_LANGUAGES)),
    check('fetched_subtitles_origin_check', oneOf(table.origin, SUBTITLE_ORIGINS)),
    check('fetched_subtitles_format_check', oneOf(table.format, SUBTITLE_FORMATS)),
    index('fetched_subtitles_file_idx').on(table.fileId),
    index('fetched_subtitles_origin_created_idx').on(table.origin, table.createdAt),
  ],
)

export const MEDIA_FILE_LYRICS_STATES = ['found', 'missing', 'failed'] as const

export const mediaFileLyrics = sqliteTable(
  'media_file_lyrics',
  {
    fileId: text('file_id')
      .primaryKey()
      .references(() => jfMediaFiles.id, { onDelete: 'cascade' }),
    stem: text('stem').notNull(),
    state: text('state', { enum: MEDIA_FILE_LYRICS_STATES }).notNull(),
    source: text('source', { enum: LYRICS_SOURCES }),
    synced: integer('synced', { mode: 'boolean' }).notNull().default(false),
    text: text('text'),
    translation: text('translation'),
    checkedAt: integer('checked_at').notNull(),
    retryAt: integer('retry_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('media_file_lyrics_state_check', oneOf(table.state, MEDIA_FILE_LYRICS_STATES)),
    check('media_file_lyrics_source_check', oneOf(table.source, LYRICS_SOURCES)),
    index('media_file_lyrics_stem_idx').on(table.stem),
  ],
)

export const subtitleSearches = sqliteTable(
  'subtitle_searches',
  {
    id: text('id').primaryKey(),
    fileId: text('file_id')
      .notNull()
      .references(() => jfMediaFiles.id, { onDelete: 'cascade' }),
    status: text('status', { enum: SUBTITLE_SEARCH_STATUSES }).notNull(),
    foundIn: text('found_in', { enum: SUBTITLE_FOUND_IN }),
    attempts: integer('attempts').notNull().default(0),
    firstSearchedAt: integer('first_searched_at').notNull(),
    lastSearchedAt: integer('last_searched_at').notNull(),
    nextSearchAt: integer('next_search_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('subtitle_searches_status_check', oneOf(table.status, SUBTITLE_SEARCH_STATUSES)),
    check(
      'subtitle_searches_found_in_check',
      sql`${table.foundIn} IS NULL OR ${oneOf(table.foundIn, SUBTITLE_FOUND_IN)}`,
    ),
    uniqueIndex('subtitle_searches_file_live_idx').on(table.fileId).where(sql`${table.deletedAt} IS NULL`),
    index('subtitle_searches_due_idx')
      .on(table.nextSearchAt)
      .where(sql`${table.nextSearchAt} IS NOT NULL AND ${table.deletedAt} IS NULL`),
  ],
)

export const appPasswords = sqliteTable(
  'app_passwords',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: APP_PASSWORD_KINDS }).notNull().default('jellyfin'),
    name: text('name').notNull(),
    secretHash: text('secret_hash').notNull(),
    lastUsedAt: integer('last_used_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    uniqueIndex('app_passwords_secret_live_idx').on(table.secretHash).where(sql`${table.deletedAt} IS NULL`),
    index('app_passwords_user_created_live_idx')
      .on(table.userId, table.createdAt)
      .where(sql`${table.deletedAt} IS NULL`),
    uniqueIndex('app_passwords_user_stremio_live_idx')
      .on(table.userId)
      .where(sql`${table.kind} = 'stremio' AND ${table.deletedAt} IS NULL`),
    check('app_passwords_kind_check', oneOf(table.kind, APP_PASSWORD_KINDS)),
  ],
)

export const appPasswordSessions = sqliteTable(
  'app_password_sessions',
  {
    id: text('id').primaryKey(),
    appPasswordId: text('app_password_id')
      .notNull()
      .references(() => appPasswords.id, { onDelete: 'cascade' }),
    tokenHash: text('token_hash').notNull(),
    clientJson: text('client_json').notNull(),
    revokedAt: integer('revoked_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    uniqueIndex('app_password_sessions_token_live_idx').on(table.tokenHash).where(sql`${table.deletedAt} IS NULL`),
    index('app_password_sessions_password_idx').on(table.appPasswordId),
  ],
)

export const apiKeys = sqliteTable(
  'api_keys',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    prefix: text('prefix').notNull(),
    secretHash: text('secret_hash').notNull(),
    scope: text('scope', { enum: API_KEY_SCOPES }).notNull().default('full'),
    expiresAt: integer('expires_at'),
    lastUsedAt: integer('last_used_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    uniqueIndex('api_keys_secret_live_idx').on(table.secretHash).where(sql`${table.deletedAt} IS NULL`),
    index('api_keys_user_created_live_idx').on(table.userId, table.createdAt).where(sql`${table.deletedAt} IS NULL`),
    check('api_keys_scope_check', oneOf(table.scope, API_KEY_SCOPES)),
  ],
)

export const storageScanSnapshots = sqliteTable(
  'storage_scan_snapshots',
  {
    id: text('id').primaryKey(),
    scanId: text('scan_id').references(() => jobs.id, { onDelete: 'set null' }),
    storageId: text('storage_id')
      .notNull()
      .references(() => storages.id, { onDelete: 'cascade' }),
    scope: text('scope'),
    checkpoint: text('checkpoint'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('storage_scan_snapshots_scope_check', sql`(${table.scope} IS NULL) = (${table.checkpoint} IS NULL)`),
    uniqueIndex('storage_scan_snapshots_scan_live_idx').on(table.scanId).where(sql`deleted_at IS NULL`),
    uniqueIndex('storage_scan_snapshots_committed_live_idx')
      .on(table.storageId)
      .where(sql`checkpoint IS NOT NULL AND deleted_at IS NULL`),
  ],
)

export const storageScanSnapshotEntries = sqliteTable(
  'storage_scan_snapshot_entries',
  {
    snapshotId: text('snapshot_id')
      .notNull()
      .references(() => storageScanSnapshots.id, { onDelete: 'cascade' }),
    remoteId: text('remote_id').notNull(),
    path: text('path').notNull(),
    fileJson: text('file_json'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    primaryKey({ columns: [table.snapshotId, table.remoteId] }),
    uniqueIndex('storage_scan_snapshot_entries_path_live_idx')
      .on(table.snapshotId, table.path)
      .where(sql`deleted_at IS NULL`),
  ],
)

export const storageUnidentifiedFiles = sqliteTable(
  'storage_unidentified_files',
  {
    id: text('id').primaryKey(),
    scanId: text('scan_id')
      .notNull()
      .references(() => jobs.id, { onDelete: 'cascade' }),
    storageId: text('storage_id')
      .notNull()
      .references(() => storages.id, { onDelete: 'cascade' }),
    objectKey: text('object_key').notNull(),
    path: text('path').notNull(),
    name: text('name').notNull(),
    revision: text('revision'),
    sizeBytes: integer('size_bytes').notNull(),
    collectionType: text('collection_type', { enum: STORAGE_SCAN_COLLECTION_TYPES }).notNull(),
    status: text('status', { enum: STORAGE_SCAN_FILE_STATUSES }).notNull(),
    reason: text('reason', { enum: STORAGE_SCAN_FILE_REASONS }).notNull(),
    error: text('error'),
    guessTitle: text('guess_title').notNull(),
    guessCreator: text('guess_creator'),
    guessYear: integer('guess_year'),
    guessSeason: integer('guess_season'),
    guessEpisode: integer('guess_episode'),
    isGuessed: integer('is_guessed', { mode: 'boolean' }).notNull().default(false),
    mediaJson: text('media_json'),
    matchKind: text('match_kind', { enum: STORAGE_SCAN_MATCH_KINDS }),
    matchTmdbId: integer('match_tmdb_id'),
    matchKey: text('match_key'),
    matchSeason: integer('match_season'),
    matchEpisode: integer('match_episode'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('storage_unidentified_files_status_check', oneOf(table.status, STORAGE_SCAN_FILE_STATUSES)),
    check('storage_unidentified_files_reason_check', oneOf(table.reason, STORAGE_SCAN_FILE_REASONS)),
    check(
      'storage_unidentified_files_collection_type_check',
      oneOf(table.collectionType, STORAGE_SCAN_COLLECTION_TYPES),
    ),
    check(
      'storage_unidentified_files_match_kind_check',
      sql`${table.matchKind} IS NULL OR ${oneOf(table.matchKind, STORAGE_SCAN_MATCH_KINDS)}`,
    ),
    uniqueIndex('storage_unidentified_files_object_live_idx')
      .on(table.storageId, table.objectKey)
      .where(sql`${table.deletedAt} IS NULL`),
    index('storage_unidentified_files_status_live_idx')
      .on(table.status, table.createdAt)
      .where(sql`${table.deletedAt} IS NULL`),
    index('storage_unidentified_files_scan_idx').on(table.scanId),
  ],
)

export {
  jfCustomListItems,
  jfCustomLists,
  jfLibraries,
  jfMediaFiles,
  jfMediaItemExternalIds,
  jfMediaItems,
  jfMediaSubtitles,
  jfPlaybackHistory,
  jfPlugins,
  jfUserPlayback,
  jfUserPreferences,
}

export type User = typeof user.$inferSelect
export type RequestRow = typeof requests.$inferSelect
export type StorageRow = typeof storages.$inferSelect
export type NewStorageRow = typeof storages.$inferInsert
export type DownloadUploadRow = typeof downloadUploads.$inferSelect
export type NewDownloadUploadRow = typeof downloadUploads.$inferInsert
export type Downloader = typeof downloaders.$inferSelect
export type DownloaderNode = typeof downloaderNodes.$inferSelect
export type NewDownloader = typeof downloaders.$inferInsert
export type Indexer = typeof indexers.$inferSelect
export type IndexerCheckRow = typeof indexerChecks.$inferSelect
export type NewIndexer = typeof indexers.$inferInsert
export type Connector = typeof connectors.$inferSelect
export type ConnectorLoginAttempt = typeof connectorLoginAttempts.$inferSelect

export const notificationChannels = sqliteTable(
  'notification_channels',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').references(() => user.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: NOTIFICATION_CHANNEL_KINDS }).notNull(),
    label: text('label').notNull(),
    config: text('config', { mode: 'json' }).$type<NotificationChannelConfig>().notNull(),
    secretsEncrypted: text('secrets_encrypted'),
    secretHints: text('secret_hints', { mode: 'json' }).$type<NotificationChannelConfig>().notNull(),
    language: text('language', { enum: NOTIFICATION_LANGUAGES }).notNull(),
    events: text('events', { mode: 'json' }).$type<MemberNotificationEvent[]>(),
    lastSentAt: integer('last_sent_at'),
    lastError: text('last_error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    uniqueIndex('notification_channels_user_live_idx').on(table.userId).where(sql`${table.deletedAt} IS NULL`),
    check('notification_channels_kind_check', oneOf(table.kind, NOTIFICATION_CHANNEL_KINDS)),
    check('notification_channels_language_check', oneOf(table.language, NOTIFICATION_LANGUAGES)),
  ],
)

export const notificationChannelDeliveries = sqliteTable(
  'notification_channel_deliveries',
  {
    id: text('id').primaryKey(),
    channelId: text('channel_id')
      .notNull()
      .references(() => notificationChannels.id, { onDelete: 'cascade' }),
    event: text('event', { enum: NOTIFICATION_EVENTS }).notNull(),
    groupKey: text('group_key'),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    status: text('status', { enum: NOTIFICATION_DELIVERY_STATUSES }).notNull(),
    attempts: integer('attempts').notNull().default(0),
    deliverAfter: integer('deliver_after').notNull(),
    sentAt: integer('sent_at'),
    error: text('error'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('notification_channel_deliveries_status_check', oneOf(table.status, NOTIFICATION_DELIVERY_STATUSES)),
    check('notification_channel_deliveries_event_check', oneOf(table.event, NOTIFICATION_EVENTS)),
    index('notification_channel_deliveries_group_idx').on(table.channelId, table.groupKey, table.status),
    index('notification_channel_deliveries_due_idx').on(table.status, table.deliverAfter),
    index('notification_channel_deliveries_sent_idx').on(table.status, table.sentAt),
  ],
)

export const inboxMessages = sqliteTable(
  'inbox_messages',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    event: text('event', { enum: NOTIFICATION_EVENTS }).notNull(),
    payload: text('payload', { mode: 'json' }).$type<Record<string, unknown>>().notNull(),
    link: text('link'),
    groupKey: text('group_key'),
    readAt: integer('read_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('inbox_messages_event_check', oneOf(table.event, NOTIFICATION_EVENTS)),
    index('inbox_messages_user_idx').on(table.userId, table.id),
    index('inbox_messages_unread_idx').on(table.userId, table.readAt, table.groupKey),
    index('inbox_messages_created_idx').on(table.createdAt),
  ],
)

export const bookAnnotations = sqliteTable(
  'book_annotations',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    fileId: text('file_id')
      .notNull()
      .references(() => jfMediaFiles.id, { onDelete: 'cascade' }),
    location: text('location').notNull(),
    quote: text('quote').notNull(),
    color: text('color', { enum: BOOK_ANNOTATION_COLORS }).notNull(),
    note: text('note'),
    chapter: text('chapter'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('book_annotations_color_check', oneOf(table.color, BOOK_ANNOTATION_COLORS)),
    index('book_annotations_user_file_live_idx').on(table.userId, table.fileId).where(sql`${table.deletedAt} IS NULL`),
  ],
)
export type BookAnnotationRow = typeof bookAnnotations.$inferSelect

export const subscriptions = sqliteTable(
  'subscriptions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    source: text('source', { enum: SUBSCRIPTION_SOURCES }).notNull(),
    sourceKey: text('source_key').notNull(),
    itemId: text('item_id').references(() => jfMediaItems.id, { onDelete: 'set null' }),
    connectorId: text('connector_id').references(() => connectors.id, { onDelete: 'cascade' }),
    listId: text('list_id').references(() => jfCustomLists.id, { onDelete: 'cascade' }),
    action: text('action', { enum: SUBSCRIPTION_ACTIONS }).notNull(),
    scope: text('scope', { enum: SUBSCRIPTION_SCOPES }),
    bookFormats: text('book_formats', { enum: AUTHOR_FOLLOW_FORMATS }),
    title: text('title'),
    url: text('url'),
    frequency: text('frequency', { enum: IMPORT_LIST_FREQUENCIES }),
    newCount: integer('new_count').notNull().default(0),
    lastResult: text('last_result', { mode: 'json' }).$type<SubscriptionCheckResult>(),
    lastError: text('last_error'),
    nextCheckAt: integer('next_check_at'),
    checkedAt: integer('checked_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('subscriptions_source_check', oneOf(table.source, SUBSCRIPTION_SOURCES)),
    check('subscriptions_action_check', oneOf(table.action, SUBSCRIPTION_ACTIONS)),
    check('subscriptions_scope_check', sql`${table.scope} IS NULL OR ${oneOf(table.scope, SUBSCRIPTION_SCOPES)}`),
    check(
      'subscriptions_book_formats_check',
      sql`${table.bookFormats} IS NULL OR ${oneOf(table.bookFormats, AUTHOR_FOLLOW_FORMATS)}`,
    ),
    check(
      'subscriptions_frequency_check',
      sql`${table.frequency} IS NULL OR ${oneOf(table.frequency, IMPORT_LIST_FREQUENCIES)}`,
    ),
    uniqueIndex('subscriptions_user_source_live_idx')
      .on(table.userId, table.source, table.sourceKey)
      .where(sql`${table.deletedAt} IS NULL`),
    index('subscriptions_source_created_live_idx')
      .on(table.source, table.createdAt)
      .where(sql`${table.deletedAt} IS NULL`),
    index('subscriptions_next_check_live_idx')
      .on(table.nextCheckAt)
      .where(sql`${table.nextCheckAt} IS NOT NULL AND ${table.deletedAt} IS NULL`),
    index('subscriptions_connector_idx').on(table.connectorId).where(sql`${table.connectorId} IS NOT NULL`),
    index('subscriptions_list_idx').on(table.listId).where(sql`${table.listId} IS NOT NULL`),
    index('subscriptions_item_idx').on(table.itemId).where(sql`${table.itemId} IS NOT NULL`),
  ],
)
export type SubscriptionRow = typeof subscriptions.$inferSelect

export const filmMatchCorrections = sqliteTable(
  'film_match_corrections',
  {
    id: text('id').primaryKey(),
    source: text('source', { enum: FILM_MATCH_SOURCES }).notNull(),
    sourceId: text('source_id').notNull(),
    mediaKey: text('media_key'),
    correctedBy: text('corrected_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('film_match_corrections_source_check', oneOf(table.source, FILM_MATCH_SOURCES)),
    uniqueIndex('film_match_corrections_source_source_id_live_idx')
      .on(table.source, table.sourceId)
      .where(sql`deleted_at IS NULL`),
  ],
)
export type FilmMatchCorrectionRow = typeof filmMatchCorrections.$inferSelect

export const subscriptionItems = sqliteTable(
  'subscription_items',
  {
    id: text('id').primaryKey(),
    subscriptionId: text('subscription_id')
      .notNull()
      .references(() => subscriptions.id, { onDelete: 'cascade' }),
    itemId: text('item_id')
      .notNull()
      .references(() => jfMediaItems.id, { onDelete: 'cascade' }),
    state: text('state', { enum: SUBSCRIPTION_ITEM_STATES }).notNull(),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('subscription_items_state_check', oneOf(table.state, SUBSCRIPTION_ITEM_STATES)),
    uniqueIndex('subscription_items_subscription_item_live_idx')
      .on(table.subscriptionId, table.itemId)
      .where(sql`${table.deletedAt} IS NULL`),
    index('subscription_items_item_idx').on(table.itemId),
  ],
)

export const shareTransfers = sqliteTable(
  'share_transfers',
  {
    id: text('id').primaryKey(),
    requestId: text('request_id').references((): AnySQLiteColumn => requests.id, { onDelete: 'set null' }),
    indexerId: text('indexer_id').references((): AnySQLiteColumn => indexers.id, { onDelete: 'set null' }),
    storageId: text('storage_id')
      .notNull()
      .references(() => storages.id, { onDelete: 'restrict' }),
    mediaKey: text('media_key').notNull(),
    category: text('category'),
    releaseId: text('release_id').notNull(),
    releaseTitle: text('release_title').notNull(),
    shareUrl: text('share_url').notNull(),
    passcodeEncrypted: text('passcode_encrypted'),
    status: text('status', { enum: SHARE_TRANSFER_STATUSES }).notNull(),
    error: text('error'),
    progressJson: text('progress_json').notNull().default('{}'),
    filedAt: integer('filed_at'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
    deletedAt: integer('deleted_at'),
  },
  (table) => [
    check('share_transfers_status_check', oneOf(table.status, SHARE_TRANSFER_STATUSES)),
    index('share_transfers_request_created_live_idx')
      .on(table.requestId, table.createdAt)
      .where(sql`${table.requestId} IS NOT NULL AND ${table.deletedAt} IS NULL`),
  ],
)
export type ShareTransferRow = typeof shareTransfers.$inferSelect
