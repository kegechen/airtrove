import { z } from 'zod'
import { type FulfilmentRules, storedFulfilmentRulesSchema } from './fulfilment-rules'
import { INTERFACE_LANGUAGES, type InterfaceLanguage } from './types/identity'
import {
  PLAYER_KINDS,
  type PlayerKind,
  SUBTITLE_RETRY_DAYS,
  SUBTITLE_RETRY_INTERVALS,
  type SubtitlePreferences,
} from './types/library'
import {
  METADATA_LANGUAGES,
  METADATA_REFRESH_INTERVALS,
  type MetadataLanguage,
  type MetadataPreferences,
} from './types/metadata'
import { NOTIFICATION_EVENTS, type NotificationEvent } from './types/notifications'
import { HOSTED_FAILURES, HOSTED_REFUSALS, type HostedFailure, type HostedRefusal } from './types/platform'
import type { WeeklyQuotas } from './types/requests'
import type { CookieCloudDriveKind, StorageRouting } from './types/storage'
import { COOKIE_CLOUD_DRIVE_KINDS } from './types/storage'

export const MAX_STREMIO_LIVE_STREAM_LIMIT = 20
export const MAX_PAUSE_LIMIT_MINUTES = 24 * 60

export interface TraktApp {
  clientId: string
  clientSecret: string
}

export interface NotificationRoute {
  event: NotificationEvent
  target: string
  enabled: boolean
}

export interface CloudLinks {
  manage: string
  editions: Record<string, string>
  services: Record<string, string>
}

export interface CloudAccount {
  id: string
  name: string
}

export interface CloudService {
  key: string
  endpoint: string
  limits: Record<string, number>
}

export interface CloudCertificateImageRef {
  url: string
  sha256: string
}

export interface LicenseCertificateImage {
  sha256: string
  svg: string
}

export interface CloudLicense {
  id: string
  edition: string
  status: string
  entitlements: string[]
  limits: Record<string, number>
  refreshAfter?: string
  certificate?: string
  certificateImage?: CloudCertificateImageRef
}

export interface CloudRegistration {
  instanceId: string | null
  license: CloudLicense | null
  rules: string | null
  account: CloudAccount | null
  services: CloudService[]
  links: CloudLinks | null
  hostedRefusal: HostedRefusal | null
  hostedFailure?: { reason: HostedFailure; message: string } | null
  syncedAt: number | null
}

export interface CloudRegistrationKey {
  privateJwk: JsonWebKey
  thumbprint: string
}

export interface CookieCloudConfig {
  endpoint: string
  uuid: string
  password: string
}

export interface CookieCloudDriveSession {
  cookie?: string
  token?: string
  updatedAt: number
}

export interface CookieCloudSessions {
  syncedAt: number
  drives: Partial<Record<CookieCloudDriveKind, CookieCloudDriveSession>>
}

export interface SiteSettingValues {
  site_origin: string
  mail_from: string
  trakt_app: TraktApp
  stremio_live_stream_limit: number
  downloader_order: string[]
  storage_routing: StorageRouting
  cookie_cloud_config: CookieCloudConfig
  cookie_cloud_sessions: CookieCloudSessions
  pause_limit_minutes: number
  lan_direct_play_enabled: boolean
  lan_direct_play_ipv4: boolean
  metadata_busy_until: number
  item_sweep_after: { itemId: string; createdAt: number }
  fulfilment_rules: FulfilmentRules
  metadata_preferences: MetadataPreferences
  subtitle_preferences: SubtitlePreferences
  subtitle_translation_key: string
  notification_routes: NotificationRoute[]
  cloud_registration: CloudRegistration
  cloud_registration_key: CloudRegistrationKey
  license_certificate_image: LicenseCertificateImage
  hash_cache: { isReporting?: boolean; lookupsPausedUntil?: number }
}

export type SiteSettingKey = keyof SiteSettingValues

export const SECRET_SITE_SETTING_KEYS = [
  'trakt_app',
  'subtitle_translation_key',
  'cloud_registration_key',
  'cookie_cloud_config',
  'cookie_cloud_sessions',
] as const satisfies readonly SiteSettingKey[]

const stringRecord = <T extends z.ZodType>(value: T) => z.record(z.string(), value)

export const siteSettingSchemas: { [K in SiteSettingKey]: z.ZodType<SiteSettingValues[K]> } = {
  site_origin: z.string().min(1),
  mail_from: z.string().min(1),
  trakt_app: z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) }),
  stremio_live_stream_limit: z.number().int().min(1).max(MAX_STREMIO_LIVE_STREAM_LIMIT),
  downloader_order: z.array(z.string()),
  storage_routing: z
    .object({
      movie: z.string().min(1).optional(),
      tv: z.string().min(1).optional(),
      music: z.string().min(1).optional(),
      ebook: z.string().min(1).optional(),
      audiobook: z.string().min(1).optional(),
    })
    .strip(),
  cookie_cloud_config: z.object({
    endpoint: z.string().url(),
    uuid: z.string().min(1),
    password: z.string().min(1),
  }),
  cookie_cloud_sessions: z.object({
    syncedAt: z.number().int().nonnegative(),
    drives: z
      .partialRecord(
        z.enum(COOKIE_CLOUD_DRIVE_KINDS),
        z.object({
          cookie: z.string().min(1).optional(),
          token: z.string().min(1).optional(),
          updatedAt: z.number().int().nonnegative(),
        }),
      )
      .transform((record) => record as Partial<Record<CookieCloudDriveKind, CookieCloudDriveSession>>),
  }),
  pause_limit_minutes: z.number().int().min(1).max(MAX_PAUSE_LIMIT_MINUTES),
  lan_direct_play_enabled: z.boolean(),
  lan_direct_play_ipv4: z.boolean(),
  metadata_busy_until: z.number().int(),
  item_sweep_after: z.object({ itemId: z.string().min(1), createdAt: z.number().int() }),
  fulfilment_rules: storedFulfilmentRulesSchema,
  metadata_preferences: z.object({
    language: z.enum(METADATA_LANGUAGES).nullable(),
    localizedArtwork: z.boolean(),
    refreshInterval: z.enum(METADATA_REFRESH_INTERVALS),
    lastRefreshedAt: z.string().nullable(),
    refreshRequestedAt: z.string().nullable(),
  }),
  subtitle_preferences: z.object({
    primaryLanguage: z.enum(['zh-Hans', 'zh-Hant']),
    fallbackLanguage: z.enum(['zh-Hans', 'zh-Hant']).nullable(),
    extraLanguage: z.enum(['en']).nullable(),
    preferBilingual: z.boolean(),
    embeddedCounts: z.boolean(),
    retryInterval: z.enum(SUBTITLE_RETRY_INTERVALS),
    retryDays: z.union(SUBTITLE_RETRY_DAYS.map((days) => z.literal(days))),
    autoSync: z.boolean(),
    translation: z.object({
      enabled: z.boolean(),
      baseUrl: z.string().nullable(),
      model: z.string(),
      keyHint: z.string().nullable(),
    }),
  }),
  subtitle_translation_key: z.string().min(1),
  notification_routes: z.array(
    z.object({ event: z.enum(NOTIFICATION_EVENTS), target: z.string().min(1), enabled: z.boolean() }),
  ),
  cloud_registration: z.object({
    instanceId: z.string().nullable(),
    rules: z.string().nullable().default(null),
    license: z
      .object({
        id: z.string(),
        edition: z.string(),
        status: z.string(),
        entitlements: z.array(z.string()),
        limits: stringRecord(z.number()),
        refreshAfter: z.string().optional(),
        certificate: z.string().optional(),
        certificateImage: z.object({ url: z.string().url(), sha256: z.string().min(1) }).optional(),
      })
      .nullable(),
    account: z.object({ id: z.string(), name: z.string() }).nullable(),
    services: z.array(z.object({ key: z.string(), endpoint: z.string(), limits: stringRecord(z.number()) })),
    links: z
      .object({ manage: z.string(), editions: stringRecord(z.string()), services: stringRecord(z.string()) })
      .nullable(),
    hostedRefusal: z.enum(HOSTED_REFUSALS).nullable(),
    hostedFailure: z
      .object({ reason: z.enum(HOSTED_FAILURES), message: z.string() })
      .nullable()
      .optional(),
    syncedAt: z.number().nullable(),
  }),
  cloud_registration_key: z.object({
    privateJwk: z.custom<JsonWebKey>((value) => typeof value === 'object' && value !== null),
    thumbprint: z.string().min(1),
  }),
  license_certificate_image: z.object({
    sha256: z.string().min(1),
    svg: z.string().min(1),
  }),
  hash_cache: z.object({ isReporting: z.boolean().optional(), lookupsPausedUntil: z.number().int().optional() }),
}

export const SITE_SETTING_KEYS = Object.keys(siteSettingSchemas) as [SiteSettingKey, ...SiteSettingKey[]]

export interface RequestPolicy {
  autoApprove: boolean
  weeklyQuotas: WeeklyQuotas
}

export interface UserSettingValues {
  interface_language: InterfaceLanguage
  metadata_language: MetadataLanguage
  default_player: PlayerKind
  request_policy: RequestPolicy
}

export type UserSettingKey = keyof UserSettingValues

const weeklyQuota = z.number().int().min(0).nullable()

export const userSettingSchemas: { [K in UserSettingKey]: z.ZodType<UserSettingValues[K]> } = {
  interface_language: z.enum(INTERFACE_LANGUAGES),
  metadata_language: z.enum(METADATA_LANGUAGES),
  default_player: z.enum(PLAYER_KINDS),
  request_policy: z.object({
    autoApprove: z.boolean(),
    weeklyQuotas: z.object({ movie: weeklyQuota, tv: weeklyQuota, music: weeklyQuota, book: weeklyQuota }),
  }),
}

export const USER_SETTING_KEYS = Object.keys(userSettingSchemas) as [UserSettingKey, ...UserSettingKey[]]
