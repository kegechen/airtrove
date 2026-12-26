import { parseSiteOrigin } from '@server/config'
import type { RuntimeSettings } from '@server/env'
import {
  MAX_PAUSE_LIMIT_MINUTES,
  MAX_STREMIO_LIVE_STREAM_LIMIT,
  type SiteSettingKey,
  type SiteSettingValues,
  type TraktApp,
} from '@shared/settings'
import { ConnectorCredentialsUnreadableError } from '../domain/connector-credentials'
import { type DerivedSecretPurpose, deriveSecret, validateInstanceSecret } from '../domain/instance-secret'
import type { SiteSettings, SiteSettingsRepo } from '../ports'
import { createSecretSealer } from './secret-sealer'
import { decodeSiteSetting } from './site-settings'

export type SiteOriginSource = 'environment' | 'setting' | 'request'

export const DEFAULT_STREMIO_LIVE_STREAM_LIMIT = 2
export const DEFAULT_PAUSE_LIMIT_MINUTES = 30
export const DEFAULT_LAN_DIRECT_PLAY_ENABLED = true
export const DEFAULT_LAN_DIRECT_PLAY_IPV4 = true

const PLAIN_RUNTIME_KEYS = [
  'site_origin',
  'mail_from',
  'stremio_live_stream_limit',
  'downloader_order',
  'storage_routing',
  'pause_limit_minutes',
  'lan_direct_play_enabled',
  'lan_direct_play_ipv4',
] as const satisfies readonly SiteSettingKey[]

type PlainRuntimeValues = Partial<Pick<SiteSettingValues, (typeof PLAIN_RUNTIME_KEYS)[number]>>

export interface ConfiguredRuntime {
  instanceSecret?: string
  siteOrigin?: string
}

export interface InstanceSecrets {
  authSecret: string
  connectorCredentialsSecret: string
  downloadResourceRefSecret: string
  lanPrefetchGrantSecret?: string
}

export interface ResolvedRuntime extends InstanceSecrets {
  siteOrigin?: string
  siteOriginSource?: SiteOriginSource
  settings: RuntimeSettings
}

export class InvalidInstanceSettingError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message)
    this.name = 'InvalidInstanceSettingError'
  }
}

export class SiteOriginFromEnvironmentError extends Error {
  constructor() {
    super('PUBLIC_APP_ORIGIN sets the site origin; remove it to change the origin here.')
    this.name = 'SiteOriginFromEnvironmentError'
  }
}

export class MissingInstanceSecretError extends Error {
  constructor() {
    super('CRYPTO_SECRET is not set, and nothing else can stand in for it: the deploy sets it as a Worker secret.')
    this.name = 'MissingInstanceSecretError'
  }
}

export async function resolveRuntime(
  deps: { siteSettingsRepo: SiteSettingsRepo },
  configured: ConfiguredRuntime,
  requestOrigin: string | undefined,
): Promise<ResolvedRuntime> {
  const rows = new Map(
    (await deps.siteSettingsRepo.getMany(['trakt_app', ...PLAIN_RUNTIME_KEYS])).map((row) => [row.key, row]),
  )
  const instanceSecret = configured.instanceSecret
  if (!instanceSecret) throw new MissingInstanceSecretError()
  validateInstanceSecret(instanceSecret)
  const [authSecret, connectorCredentialsSecret, downloadResourceRefSecret, lanPrefetchGrantSecret] = await Promise.all([
    derivedSecret(instanceSecret, 'better-auth'),
    derivedSecret(instanceSecret, 'connector-credentials'),
    derivedSecret(instanceSecret, 'download-resource-ref'),
    derivedSecret(instanceSecret, 'lan-prefetch-grant'),
  ])
  const sealer = createSecretSealer(() => connectorCredentialsSecret)
  const plain: PlainRuntimeValues = {}
  for (const key of PLAIN_RUNTIME_KEYS) {
    const row = rows.get(key)
    if (row) Object.assign(plain, { [key]: await decodeSiteSetting(key, row, sealer) })
  }
  const traktRow = rows.get('trakt_app')
  const trakt = await readableTrakt(async () => (traktRow ? decodeSiteSetting('trakt_app', traktRow, sealer) : null))
  return {
    authSecret,
    connectorCredentialsSecret,
    downloadResourceRefSecret,
    lanPrefetchGrantSecret,
    ...resolveSiteOrigin(configured.siteOrigin, plain.site_origin, requestOrigin),
    settings: toSettings(plain, trakt),
  }
}

export async function readSettings(deps: { siteSettings: SiteSettings }) {
  const [plain, trakt] = await Promise.all([
    deps.siteSettings.getMany(PLAIN_RUNTIME_KEYS),
    readableTrakt(() => deps.siteSettings.get('trakt_app')),
  ])
  return { siteOrigin: plain.site_origin, settings: toSettings(plain, trakt) }
}

function toSettings(stored: PlainRuntimeValues, trakt: TraktApp | null): RuntimeSettings {
  return {
    mailFrom: stored.mail_from ?? null,
    trakt,
    stremioLiveStreamLimit: stored.stremio_live_stream_limit ?? DEFAULT_STREMIO_LIVE_STREAM_LIMIT,
    downloaderOrder: stored.downloader_order ?? [],
    storageRouting: stored.storage_routing ?? {},
    pauseLimitMinutes: stored.pause_limit_minutes ?? DEFAULT_PAUSE_LIMIT_MINUTES,
    lanDirectPlayEnabled: stored.lan_direct_play_enabled ?? DEFAULT_LAN_DIRECT_PLAY_ENABLED,
    lanDirectPlayIpv4: stored.lan_direct_play_ipv4 ?? DEFAULT_LAN_DIRECT_PLAY_IPV4,
  }
}

async function readableTrakt(read: () => Promise<TraktApp | null>): Promise<TraktApp | null> {
  try {
    return await read()
  } catch (error) {
    if (!(error instanceof ConnectorCredentialsUnreadableError)) throw error
    console.warn(JSON.stringify({ event: 'instance.trakt_secret.unreadable' }))
    return null
  }
}

function resolveSiteOrigin(
  configured: string | undefined,
  stored: string | undefined,
  requestOrigin: string | undefined,
): Pick<ResolvedRuntime, 'siteOrigin' | 'siteOriginSource'> {
  if (configured) return { siteOrigin: configured, siteOriginSource: 'environment' }
  if (stored) return { siteOrigin: stored, siteOriginSource: 'setting' }
  const origin = requestOrigin ? usableOrigin(requestOrigin) : undefined
  return origin ? { siteOrigin: origin, siteOriginSource: 'request' } : {}
}

export function adoptSiteOrigin(deps: { siteSettings: SiteSettings }, origin: string, now: number): Promise<string> {
  return deps.siteSettings.getOrInsert('site_origin', origin, now)
}

export interface InstanceSettingsChange {
  siteOrigin?: string
  mailFrom?: string | null
  trakt?: { clientId: string; clientSecret?: string } | null
  stremioLiveStreamLimit?: number
  pauseLimitMinutes?: number
  lanDirectPlayEnabled?: boolean
  lanDirectPlayIpv4?: boolean
}

type SettingWrite = { [K in SiteSettingKey]: [key: K, value: SiteSettingValues[K]] }[SiteSettingKey]

export async function updateInstanceSettings(
  deps: { siteSettings: SiteSettings },
  context: { siteOriginSource?: SiteOriginSource },
  change: InstanceSettingsChange,
  now: number,
): Promise<void> {
  const writes: SettingWrite[] = []
  const clears: SiteSettingKey[] = []

  if (change.siteOrigin !== undefined) {
    if (context.siteOriginSource === 'environment') throw new SiteOriginFromEnvironmentError()
    const origin = usableOrigin(change.siteOrigin)
    if (!origin) {
      throw new InvalidInstanceSettingError(
        'siteOrigin',
        'The site origin must be an HTTPS origin, such as https://airtrove.example, with no path.',
      )
    }
    writes.push(['site_origin', origin])
  }
  if (change.mailFrom !== undefined) {
    const from = change.mailFrom?.trim()
    if (!from) clears.push('mail_from')
    else if (!EMAIL_ADDRESS.test(from)) {
      throw new InvalidInstanceSettingError(
        'mailFrom',
        'The sender must be an email address, such as no-reply@airtrove.example.',
      )
    } else writes.push(['mail_from', from])
  }
  if (change.trakt !== undefined) {
    if (change.trakt === null) clears.push('trakt_app')
    else {
      const clientId = change.trakt.clientId.trim()
      if (!clientId) throw new InvalidInstanceSettingError('trakt', 'The Trakt client ID is required.')
      const clientSecret =
        change.trakt.clientSecret?.trim() ||
        (await readableTrakt(() => deps.siteSettings.get('trakt_app')))?.clientSecret
      if (!clientSecret) throw new InvalidInstanceSettingError('trakt', 'The Trakt client secret is required.')
      writes.push(['trakt_app', { clientId, clientSecret }])
    }
  }
  if (change.stremioLiveStreamLimit !== undefined) {
    const limit = change.stremioLiveStreamLimit
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_STREMIO_LIVE_STREAM_LIMIT) {
      throw new InvalidInstanceSettingError(
        'stremioLiveStreamLimit',
        `The Stremio stream limit must be a whole number from 1 to ${MAX_STREMIO_LIVE_STREAM_LIMIT}.`,
      )
    }
    writes.push(['stremio_live_stream_limit', limit])
  }
  if (change.pauseLimitMinutes !== undefined) {
    const minutes = change.pauseLimitMinutes
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_PAUSE_LIMIT_MINUTES) {
      throw new InvalidInstanceSettingError(
        'pauseLimitMinutes',
        `The pause limit must be a whole number of minutes from 1 to ${MAX_PAUSE_LIMIT_MINUTES}.`,
      )
    }
    writes.push(['pause_limit_minutes', minutes])
  }
  if (change.lanDirectPlayEnabled !== undefined) {
    writes.push(['lan_direct_play_enabled', change.lanDirectPlayEnabled])
  }
  if (change.lanDirectPlayIpv4 !== undefined) {
    writes.push(['lan_direct_play_ipv4', change.lanDirectPlayIpv4])
  }

  for (const [key, value] of writes) await deps.siteSettings.set(key, value, now)
  await deps.siteSettings.delete(clears, now)
}

const EMAIL_ADDRESS = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/

function usableOrigin(value: string): string | undefined {
  try {
    return parseSiteOrigin(value)
  } catch {
    return undefined
  }
}

const derived = new Map<string, Promise<string>>()

function derivedSecret(instanceSecret: string, purpose: DerivedSecretPurpose): Promise<string> {
  const key = `${purpose}\u0000${instanceSecret}`
  let value = derived.get(key)
  if (!value) {
    value = deriveSecret(instanceSecret, purpose)
    derived.set(key, value)
  }
  return value
}
