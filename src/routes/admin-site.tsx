import { COMMUNITY_EDITION, type EditionSummary, type EditionUpgrade, type EditionUsageItem } from '@shared/editions'
import type { InstanceSettings, InstanceSettingsPatch, InstanceVersion } from '@shared/types/platform'
import { SYNC_FORK_DOCS_URL } from '@shared/version'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { ArrowDown, ArrowUp, ArrowUpRight, Award, Minus, Plus, Star } from 'lucide-react'
import { type FormEvent, type ReactNode, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { BrandMark } from '@/app/app-shell/app-sidebar'
import { AdminGlyph } from '@/features/admin/admin-glyphs'
import { nodeName } from '@/features/admin/admin-nodes'
import { AdminBar, AdminMain, adminButtonClass, adminButtonLightClass, DotLabel } from '@/features/admin/admin-ui'
import { CertificateCardModal } from '@/features/license/certificate-card-modal'
import { PendingClaim, useCloudClaim, useLicenseSync } from '@/features/license/cloud-account'
import { useEdition } from '@/features/license/pro-gate'
import { dateLocale } from '@/features/requests/request-status'
import {
  ApiError,
  cancelLanCachePrefetch,
  getDownloaderOrder,
  getInstanceSettings,
  getLanCacheStatus,
  prefetchToLanCache,
  setDownloaderOrder,
  updateInstanceSettings,
} from '@/shared/api'
import { useInstanceVersion } from '@/shared/lib/hooks/use-instance-version'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn, formatBytes } from '@/shared/lib/utils'
import { Input } from '@/shared/ui/input'

export function AdminSitePage() {
  const { t } = useTranslation()
  const edition = useEdition()
  const version = useInstanceVersion()
  const settings = useQuery({ queryKey: queryKeys.instanceSettings, queryFn: getInstanceSettings })
  const loading = edition.isLoading && settings.isLoading

  return (
    <>
      <AdminBar title={t('navAdminSite')} />
      <AdminMain>
        {loading ? <p className="text-[14px] text-ink-3">{t('loading')}</p> : null}
        {version.data?.updateAvailable && version.data.latest ? <UpdateNoticeCard version={version.data} /> : null}
        {edition.data ? (
          <div id="license">
            <EditionCard summary={edition.data} version={version.data} />
          </div>
        ) : null}
        {settings.data ? <SiteSettings settings={settings.data} /> : null}
      </AdminMain>
    </>
  )
}

function UpdateNoticeCard({ version }: { version: InstanceVersion }) {
  const { t } = useTranslation()
  const latest = version.latest
  if (!latest) return null
  return (
    <section
      aria-labelledby="site-update-title"
      className="mb-5 rounded-2xl border border-line bg-ground-raise px-5 py-4 sm:px-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-2.5">
            <DotLabel tone="ok">{t('siteUpdateBadge')}</DotLabel>
            <h2 id="site-update-title" className="font-bold text-[15.5px] text-ink">
              {t('siteUpdateTitle', { current: `v${version.current}`, latest: latest.tagName })}
            </h2>
          </div>
          <p className="text-[13px] text-ink-2 leading-relaxed">{t('siteUpdateSyncForkGuide')}</p>
          {latest.notes ? (
            <div className="mt-2 rounded-xl border border-line bg-glass/40 px-3.5 py-2.5">
              <p className="mb-1 font-semibold text-[11.5px] text-ink-3 uppercase tracking-wide">
                {t('siteUpdateWhatChanged')}
              </p>
              <p className="line-clamp-4 whitespace-pre-line text-[12.5px] text-ink-2 leading-relaxed">
                {latest.notes}
              </p>
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <a href={latest.url} target="_blank" rel="noreferrer" className={adminButtonLightClass}>
            {t('siteUpdateReleaseNotes')}
            <ArrowUpRight aria-hidden="true" />
          </a>
          <a href={SYNC_FORK_DOCS_URL} target="_blank" rel="noreferrer" className={adminButtonClass}>
            {t('siteUpdateSyncForkLink')}
            <ArrowUpRight aria-hidden="true" />
          </a>
        </div>
      </div>
    </section>
  )
}

function maskClientId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id
}

function EditionCrest({ name }: { name: string }) {
  return (
    <span className="site-pro-crest inline-flex h-[22px] shrink-0 items-center gap-1 rounded-full px-2.5 font-bold text-[11px] tracking-[0.08em]">
      <Star className="size-2.5 fill-current" aria-hidden="true" />
      {name.toUpperCase()}
    </span>
  )
}

function EditionCard({ summary, version }: { summary: EditionSummary; version?: InstanceVersion }) {
  const { t, i18n } = useTranslation()
  const sync = useLicenseSync()
  const [certificateOpen, setCertificateOpen] = useState(false)
  const account = summary.account
  const paid = summary.edition !== COMMUNITY_EDITION
  const editionName = summary.editionName ?? summary.edition
  const unlocked = summary.features.length > 0
  const certificateSha = summary.license?.certificateImageSha256 ?? null
  const { claim, clearClaim, start } = useCloudClaim(Boolean(account))
  const full = summary.usage.filter((item) => item.max !== null && item.used >= item.max).length
  const synced = summary.license?.syncedAt
    ? t('licenseSyncedAt', { time: dayjs(summary.license.syncedAt).locale(dateLocale(i18n.language)).fromNow() })
    : null

  return (
    <section
      aria-labelledby="site-edition-title"
      className={cn('overflow-hidden rounded-2xl border border-line bg-ground-raise', paid && 'site-edition-pro')}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-4 px-5 py-5 sm:px-6">
        <BrandMark className="size-12" />
        <div className="min-w-0 flex-1 basis-[240px]">
          <div className="flex flex-wrap items-center gap-2.5">
            <h2
              id="site-edition-title"
              className="truncate font-bold text-[20px] text-ink leading-tight tracking-[-0.02em]"
            >
              Airtrove
            </h2>
            {paid ? (
              <EditionCrest name={editionName} />
            ) : (
              <span className="inline-flex h-[22px] items-center rounded-full bg-glass-hover px-2.5 font-semibold text-[11.5px] text-ink-2">
                {t('editionCommunity')}
              </span>
            )}
            {version ? (
              <span
                title={version.commit ? `${version.current} (${version.commit})` : version.current}
                className="inline-flex h-[22px] items-center rounded-full border border-line bg-glass px-2.5 font-mono text-[11.5px] text-ink-2"
              >
                {`v${version.current}`}
                {version.commit ? ` · ${version.commit}` : ''}
              </span>
            ) : null}
          </div>
          <p className="mt-1 text-[13px] text-ink-3 leading-relaxed">
            {account ? (
              <>
                {t('cloudAccount')} <strong className="font-semibold text-ink-2">{account.name}</strong>
                {' · '}
                {paid
                  ? unlocked
                    ? t('siteProUnlocked')
                    : t('siteEditionConnected', { edition: editionName })
                  : `${t('editionCommunityLead', { count: summary.usage.length })}${
                      full > 0 ? t('editionCommunityFull', { count: full }) : ''
                    }`}
                {synced ? ` · ${synced}` : null}
              </>
            ) : (
              <>
                {t('cloudAccountNotConnected')} ·{' '}
                {paid ? t('siteEditionConnected', { edition: editionName }) : t('cloudAccountLead')}
              </>
            )}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {certificateSha && summary.license ? (
            <button
              type="button"
              className={cn(adminButtonClass, 'site-cert-trigger')}
              onClick={() => setCertificateOpen(true)}
            >
              <Award aria-hidden="true" />
              {t('siteViewCertificate')}
            </button>
          ) : null}
          {account ? (
            <>
              <button
                type="button"
                className={adminButtonClass}
                disabled={sync.isPending}
                onClick={() => sync.mutate()}
              >
                <AdminGlyph name="refresh" />
                {t('licenseSyncNow')}
              </button>
              {summary.manageUrl ? (
                <a href={summary.manageUrl} target="_blank" rel="noreferrer" className={adminButtonClass}>
                  {t('cloudAccountManage')}
                  <ArrowUpRight aria-hidden="true" />
                </a>
              ) : null}
            </>
          ) : claim ? null : (
            <button
              type="button"
              className={adminButtonLightClass}
              disabled={start.isPending}
              onClick={() => start.mutate()}
            >
              {t('cloudAccountConnect')}
            </button>
          )}
        </div>
      </div>

      {claim && !account ? (
        <div className="pb-5 [&>div]:mt-0">
          <PendingClaim claim={claim} onRestart={clearClaim} />
        </div>
      ) : null}

      <ul className="grid grid-cols-2 border-line border-t sm:grid-cols-3 lg:grid-cols-6">
        {summary.usage.map((item) => (
          <UsageCell key={item.limit} item={item} />
        ))}
      </ul>

      {unlocked && summary.upgrades.length === 0 ? null : <EditionOffer summary={summary} />}

      {certificateSha && summary.license ? (
        <CertificateCardModal
          open={certificateOpen}
          onOpenChange={setCertificateOpen}
          edition={summary.license.edition}
          licenseId={summary.license.id}
          certificateImageSha256={certificateSha}
          accountName={account?.name}
        />
      ) : null}
    </section>
  )
}

function UsageCell({ item }: { item: EditionUsageItem }) {
  const { t } = useTranslation()
  const unlimited = item.max === null
  const isFull = !unlimited && item.max !== null && item.used >= item.max
  const ratio = item.max ? Math.min(1, item.used / item.max) : 0
  const detail = item.names.join(t('listSeparator'))

  return (
    <li
      className="-mt-px -ml-px flex min-w-0 flex-col gap-2 border-line border-t border-l px-5 py-4 sm:px-6"
      data-full={isFull || undefined}
    >
      <span className="truncate font-medium text-[12.5px] text-ink-3">{t(`editionLimit_${item.limit}`)}</span>
      {unlimited || item.max === null ? (
        <div className="flex items-baseline gap-1">
          <b className="font-bold text-[22px] text-ink leading-none tracking-[-0.02em] tabular-nums">{item.used}</b>
          {unlimited ? (
            <span className="font-semibold text-[13px] text-pro" aria-hidden="true">
              / ∞
            </span>
          ) : null}
        </div>
      ) : (
        <b
          className={cn(
            'font-bold text-[22px] leading-none tracking-[-0.02em] tabular-nums',
            isFull ? 'text-pro' : 'text-ink',
          )}
        >
          {`${item.used} / ${item.max}`}
        </b>
      )}
      {unlimited || item.max === null ? null : (
        <span className="h-1 overflow-hidden rounded-full bg-glass-hover" aria-hidden="true">
          <i
            className={cn('block h-full rounded-full', isFull ? 'bg-pro' : 'bg-ink-2')}
            style={{ width: `${ratio * 100}%` }}
          />
        </span>
      )}
      <span className="line-clamp-2 text-[11.5px] text-ink-3 leading-snug">{detail ?? '—'}</span>
    </li>
  )
}

function EditionOffer({ summary }: { summary: EditionSummary }) {
  const { t } = useTranslation()
  const sync = useLicenseSync()
  if (summary.upgrades.length === 0) return null
  return (
    <section
      aria-labelledby="edition-offer-title"
      className="site-pro-band grid gap-x-8 gap-y-5 px-5 py-5 sm:px-6 lg:grid-cols-[minmax(0,1fr)_248px] lg:items-center"
    >
      <div className="min-w-0">
        <div className="flex flex-wrap items-center gap-2.5">
          <Star className="size-3.5 fill-current text-pro" aria-hidden="true" />
          <h2 id="edition-offer-title" className="font-bold text-[16px] text-ink tracking-[-0.015em]">
            {t('editionOfferTitle')}
          </h2>
          <span className="text-[12.5px] text-ink-3">{t('editionOfferLead')}</span>
        </div>
        <ul className="mt-3.5 grid gap-2 sm:grid-cols-2">
          {summary.upgrades.map((upgrade) => (
            <li key={upgrade.key} className="rounded-xl border border-line px-3.5 py-2.5">
              <p className="font-semibold text-[13.5px] text-ink">{upgrade.name}</p>
              <p className="mt-0.5 text-[12px] text-ink-3 leading-snug">{upgradeLead(upgrade, t)}</p>
            </li>
          ))}
        </ul>
      </div>
      <div className="flex flex-col gap-2">
        {summary.upgrades.map((upgrade) =>
          upgrade.purchaseUrl ? (
            <a
              key={upgrade.key}
              href={upgrade.purchaseUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex h-10 w-full items-center justify-center rounded-[10px] bg-pro px-4 font-bold text-[14px] text-pro-ink transition-opacity hover:opacity-90"
            >
              {t('editionBuy', { edition: upgrade.name })}
            </a>
          ) : null,
        )}
        <p className="text-center text-[11.5px] text-ink-3 leading-snug">{t('proBuyHint')}</p>
        <button
          type="button"
          className="self-center font-semibold text-[12.5px] text-ink-2 underline-offset-4 transition-colors hover:text-ink hover:underline disabled:opacity-40"
          disabled={sync.isPending}
          onClick={() => sync.mutate()}
        >
          {t('proBoughtSync')}
        </button>
      </div>
    </section>
  )
}

function upgradeLead(upgrade: EditionUpgrade, t: (key: string, options?: Record<string, unknown>) => string): string {
  const caps = Object.entries(upgrade.quotas).filter(([, cap]) => typeof cap === 'number')
  if (caps.length === 0) return t('editionUpgradeAllLimits')
  return caps.map(([limit, cap]) => `${t(`editionLimit_${limit}`)} ${cap}`).join(' · ')
}

function SiteSettings({ settings }: { settings: InstanceSettings }) {
  const { t } = useTranslation()
  return (
    <>
      <SettingsGroup id="site-services-heading" title={t('siteServicesTitle')}>
        <SiteOriginRow key={settings.site.origin ?? ''} settings={settings} />
        <MailRow key={settings.mail.from ?? ''} settings={settings} />
      </SettingsGroup>
      <SettingsGroup id="site-integrations-heading" title={t('siteIntegrationsTitle')}>
        <TraktRow key={`${settings.trakt.clientId}:${settings.trakt.configured}`} settings={settings} />
        <StremioLimitRow settings={settings} />
      </SettingsGroup>
      <SettingsGroup id="site-downloads-heading" title={t('siteDownloadsTitle')}>
        <StreamingRow settings={settings} />
        <LanDirectPlayRow settings={settings} />
        <DownloaderOrderRow />
        <PauseLimitRow settings={settings} />
      </SettingsGroup>
    </>
  )
}

function SettingsGroup({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="mt-10">
      <h2 id={id} className="mb-3.5 font-bold text-[15px] text-ink">
        {title}
      </h2>
      <div className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-ground-raise">
        {children}
      </div>
    </section>
  )
}

function SettingRow({
  title,
  titleFor,
  status,
  description,
  value,
  action,
  form,
}: {
  title: string
  titleFor?: string
  status?: ReactNode
  description: ReactNode
  value?: ReactNode
  action?: ReactNode
  form?: ReactNode
}) {
  const Title = titleFor ? 'label' : 'span'
  return (
    <div className="px-5 py-4 sm:px-6">
      <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
        <div className={cn('min-w-0 flex-1', value ? 'basis-[280px]' : 'basis-0')}>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
            <Title htmlFor={titleFor} className="font-semibold text-[14.5px] text-ink">
              {title}
            </Title>
            {status}
          </div>
          <p className="mt-1 max-w-[60ch] text-[12.5px] text-ink-3 leading-relaxed">{description}</p>
        </div>
        {form ? null : (
          <div
            className={cn(
              'flex min-w-0 max-w-full items-center justify-end gap-4',
              value && 'max-sm:w-full max-sm:justify-between',
            )}
          >
            {value}
            {action}
          </div>
        )}
      </div>
      {form ? <div className="mt-4 max-w-[560px]">{form}</div> : null}
    </div>
  )
}

function SettingValue({ children, muted }: { children: ReactNode; muted?: boolean }) {
  return (
    <span className={cn('min-w-0 truncate text-[13px]', muted ? 'text-ink-3' : 'font-mono text-ink-2')}>
      {children}
    </span>
  )
}

function FormActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2 pt-1">{children}</div>
}

const cancelClass = 'px-2 font-semibold text-[12.5px] text-ink-3 transition-colors hover:text-ink'

function useSaveSetting(onInvalid?: () => void) {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  return useMutation({
    mutationFn: (patch: InstanceSettingsPatch) => updateInstanceSettings(patch),
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKeys.instanceSettings, saved)
      toast.success(t('instanceSaved'))
    },
    onError: (failure) => {
      if (onInvalid && failure instanceof ApiError && failure.problemType === 'invalid-instance-setting') onInvalid()
      else toast.error(t('instanceSaveFailed'))
    },
  })
}

function SiteOriginRow({ settings }: { settings: InstanceSettings }) {
  const { t } = useTranslation()
  const current = settings.site.origin ?? ''
  const fromEnvironment = settings.site.source === 'environment'
  const [editing, setEditing] = useState(!current && !fromEnvironment)
  const [origin, setOrigin] = useState(current)
  const [error, setError] = useState<string | null>(null)
  const save = useSaveSetting(() => setError(t('siteOriginInvalid')))

  function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    save.mutate({ siteOrigin: origin.trim() }, { onSuccess: () => setEditing(false) })
  }

  return (
    <SettingRow
      title={t('siteOriginLabel')}
      titleFor={editing ? 'site-origin' : undefined}
      status={
        fromEnvironment ? (
          <span className="inline-flex h-5 items-center rounded-md bg-glass-hover px-2 font-semibold text-[11px] text-ink-2">
            {t('siteEnvManaged')}
          </span>
        ) : null
      }
      description={
        fromEnvironment ? t('siteOriginFromEnvironment') : current ? t('siteOriginLead') : t('siteOriginUnknown')
      }
      value={<SettingValue muted={!current}>{current || t('siteNotConfigured')}</SettingValue>}
      action={
        fromEnvironment ? null : (
          <button
            type="button"
            className={adminButtonClass}
            onClick={() => {
              setOrigin(current)
              setError(null)
              setEditing(true)
            }}
          >
            {t('siteEdit')}
          </button>
        )
      }
      form={
        editing ? (
          <form onSubmit={submit} noValidate className="flex flex-col gap-2.5">
            <Input
              id="site-origin"
              type="url"
              inputMode="url"
              placeholder={t('siteOriginPlaceholder')}
              value={origin}
              onChange={(event) => setOrigin(event.target.value)}
              aria-invalid={error ? true : undefined}
              className="font-mono text-base mouse:text-[13px]"
              autoComplete="off"
              spellCheck={false}
            />
            {error ? (
              <p role="alert" className="text-[12.5px] text-danger">
                {error}
              </p>
            ) : null}
            {current ? <p className="text-[12.5px] text-in-flight">{t('siteOriginPasskeyWarning')}</p> : null}
            <FormActions>
              <button
                type="submit"
                className={adminButtonLightClass}
                disabled={origin.trim() === current || !origin.trim() || save.isPending}
              >
                {t('save')}
              </button>
              {current ? (
                <button
                  type="button"
                  className={cancelClass}
                  onClick={() => {
                    setOrigin(current)
                    setError(null)
                    setEditing(false)
                  }}
                >
                  {t('cancel')}
                </button>
              ) : null}
            </FormActions>
          </form>
        ) : null
      }
    />
  )
}

function StreamingRow({ settings }: { settings: InstanceSettings }) {
  const { t } = useTranslation()
  const on = settings.streaming.available
  return (
    <SettingRow
      title={t('siteStreamingTitle')}
      status={<DotLabel tone={on ? 'ok' : 'warn'}>{t(on ? 'siteStreamingOn' : 'siteStreamingOff')}</DotLabel>}
      description={t(on ? 'siteStreamingOnHint' : 'siteStreamingOffHint')}
    />
  )
}

function MailRow({ settings }: { settings: InstanceSettings }) {
  const { t } = useTranslation()
  const current = settings.mail.from ?? ''
  const [editing, setEditing] = useState(false)
  const [from, setFrom] = useState(current)
  const [error, setError] = useState<string | null>(null)
  const save = useSaveSetting(() => setError(t('mailFromInvalid')))

  function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    save.mutate({ mailFrom: from.trim() || null }, { onSuccess: () => setEditing(false) })
  }

  return (
    <SettingRow
      title={t('mailFromLabel')}
      titleFor={editing ? 'mail-from' : undefined}
      status={
        !settings.mail.available ? (
          <DotLabel tone="warn">{t('siteMailUnavailableShort')}</DotLabel>
        ) : current ? (
          <DotLabel tone="ok">{t('siteMailReady')}</DotLabel>
        ) : null
      }
      description={settings.mail.available ? (editing ? t('mailFromHint') : t('mailLead')) : t('mailUnavailable')}
      value={<SettingValue muted={!current}>{current || t('siteNotConfigured')}</SettingValue>}
      action={
        <button
          type="button"
          className={adminButtonClass}
          onClick={() => {
            setFrom(current)
            setError(null)
            setEditing(true)
          }}
        >
          {current ? t('siteEdit') : t('siteConfigure')}
        </button>
      }
      form={
        editing ? (
          <form onSubmit={submit} noValidate className="flex flex-col gap-2.5">
            <Input
              id="mail-from"
              type="email"
              inputMode="email"
              placeholder={t('mailFromPlaceholder')}
              value={from}
              onChange={(event) => setFrom(event.target.value)}
              aria-invalid={error ? true : undefined}
              className="font-mono text-base mouse:text-[13px]"
              autoComplete="off"
              spellCheck={false}
            />
            {error ? (
              <p role="alert" className="text-[12.5px] text-danger">
                {error}
              </p>
            ) : null}
            <FormActions>
              <button
                type="submit"
                className={adminButtonLightClass}
                disabled={from.trim() === current || save.isPending}
              >
                {t('save')}
              </button>
              <button
                type="button"
                className={cancelClass}
                onClick={() => {
                  setFrom(current)
                  setError(null)
                  setEditing(false)
                }}
              >
                {t('cancel')}
              </button>
            </FormActions>
          </form>
        ) : null
      }
    />
  )
}

function TraktRow({ settings }: { settings: InstanceSettings }) {
  const { t } = useTranslation()
  const configured = settings.trakt.configured
  const [editing, setEditing] = useState(false)
  const [clientId, setClientId] = useState(settings.trakt.clientId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [error, setError] = useState<string | null>(null)
  const save = useSaveSetting(() => setError(t('traktIncomplete')))

  function submit(event: FormEvent) {
    event.preventDefault()
    setError(null)
    if (!clientId.trim() || (!configured && !clientSecret.trim())) {
      setError(t('traktIncomplete'))
      return
    }
    save.mutate(
      {
        trakt: { clientId: clientId.trim(), ...(clientSecret.trim() ? { clientSecret: clientSecret.trim() } : {}) },
      },
      {
        onSuccess: () => {
          setClientSecret('')
          setEditing(false)
        },
      },
    )
  }

  const changed = clientId.trim() !== (settings.trakt.clientId ?? '') || clientSecret.trim() !== ''

  return (
    <SettingRow
      title={t('traktTitle')}
      status={configured ? <DotLabel tone="ok">{t('siteTraktConfigured')}</DotLabel> : null}
      description={t('traktLead')}
      value={
        configured && settings.trakt.clientId ? (
          <SettingValue>{maskClientId(settings.trakt.clientId)}</SettingValue>
        ) : (
          <SettingValue muted>{t('siteNotConfigured')}</SettingValue>
        )
      }
      action={
        <button
          type="button"
          className={adminButtonClass}
          onClick={() => {
            setClientId(settings.trakt.clientId ?? '')
            setClientSecret('')
            setError(null)
            setEditing(true)
          }}
        >
          {configured ? t('siteEdit') : t('siteConfigure')}
        </button>
      }
      form={
        editing ? (
          <form onSubmit={submit} noValidate className="flex flex-col gap-3">
            <div className="grid gap-3 sm:grid-cols-2">
              <div>
                <label htmlFor="trakt-client-id" className="mb-1.5 block font-semibold text-[12px] text-ink-2">
                  {t('traktClientIdLabel')}
                </label>
                <Input
                  id="trakt-client-id"
                  value={clientId}
                  onChange={(event) => setClientId(event.target.value)}
                  className="font-mono text-base mouse:text-[13px]"
                  autoComplete="off"
                  spellCheck={false}
                />
              </div>
              <div>
                <label htmlFor="trakt-client-secret" className="mb-1.5 block font-semibold text-[12px] text-ink-2">
                  {t('traktClientSecretLabel')}
                </label>
                <Input
                  id="trakt-client-secret"
                  type="password"
                  value={clientSecret}
                  placeholder={configured ? t('traktClientSecretKept') : undefined}
                  onChange={(event) => setClientSecret(event.target.value)}
                  className="font-mono text-base mouse:text-[13px]"
                  autoComplete="new-password"
                  spellCheck={false}
                />
              </div>
            </div>
            {error ? (
              <p role="alert" className="text-[12.5px] text-danger">
                {error}
              </p>
            ) : null}
            <FormActions>
              <button type="submit" className={adminButtonLightClass} disabled={!changed || save.isPending}>
                {t('save')}
              </button>
              <button
                type="button"
                className={cancelClass}
                onClick={() => {
                  setClientId(settings.trakt.clientId ?? '')
                  setClientSecret('')
                  setError(null)
                  setEditing(false)
                }}
              >
                {t('cancel')}
              </button>
              {configured ? (
                <button
                  type="button"
                  className={cn(adminButtonClass, 'ml-auto text-danger')}
                  disabled={save.isPending}
                  onClick={() => save.mutate({ trakt: null }, { onSuccess: () => setEditing(false) })}
                >
                  {t('traktRemove')}
                </button>
              ) : null}
            </FormActions>
          </form>
        ) : null
      }
    />
  )
}

function StremioLimitRow({ settings }: { settings: InstanceSettings }) {
  const { t } = useTranslation()
  const save = useSaveSetting()
  const current = settings.stremioLiveStreamLimit

  return (
    <SettingRow
      title={t('stremioLimitTitle')}
      description={`${t('stremioLimitLabel')} · ${t('stremioLimitHint')}`}
      action={
        <Stepper
          value={current}
          label={t('stremioLimitLabel')}
          decreaseLabel={t('siteStremioDecrease')}
          increaseLabel={t('siteStremioIncrease')}
          disabled={save.isPending}
          canDecrease={current > 1}
          canIncrease={current < 20}
          onChange={(delta) => save.mutate({ stremioLiveStreamLimit: Math.max(1, Math.min(20, current + delta)) })}
        />
      }
    />
  )
}

function LanDirectPlayRow({ settings }: { settings: InstanceSettings }) {
  const { t } = useTranslation()
  const save = useSaveSetting()
  const enabled = settings.lanDirectPlayEnabled ?? true
  const allowIpv4 = settings.lanDirectPlayIpv4 ?? true
  return (
    <>
      <SettingRow
        title={t('lanDirectPlayTitle')}
        status={<DotLabel tone={enabled ? 'ok' : 'off'}>{enabled ? t('lanDirectPlayOn') : t('lanDirectPlayOff')}</DotLabel>}
        description={t('lanDirectPlayHint')}
        action={
          <button
            type="button"
            className={adminButtonClass}
            disabled={save.isPending}
            onClick={() => save.mutate({ lanDirectPlayEnabled: !enabled })}
          >
            {enabled ? t('lanDirectPlayDisable') : t('lanDirectPlayEnable')}
          </button>
        }
      />
      {enabled ? (
        <SettingRow
          title={t('lanDirectPlayIpv4Title')}
          status={
            <DotLabel tone={allowIpv4 ? 'ok' : 'off'}>
              {allowIpv4 ? t('lanDirectPlayOn') : t('lanDirectPlayOff')}
            </DotLabel>
          }
          description={t('lanDirectPlayIpv4Hint')}
          action={
            <button
              type="button"
              className={adminButtonClass}
              disabled={save.isPending}
              onClick={() => save.mutate({ lanDirectPlayIpv4: !allowIpv4 })}
            >
              {allowIpv4 ? t('lanDirectPlayDisable') : t('lanDirectPlayEnable')}
            </button>
          }
        />
      ) : null}
      <LanCacheStatusRow />
    </>
  )
}

function LanCacheStatusRow() {
  const { t } = useTranslation()
  const qc = useQueryClient()
  const statusQuery = useQuery({
    queryKey: queryKeys.lanCacheStatus,
    queryFn: getLanCacheStatus,
    refetchInterval: (query) => {
      const nodes = query.state.data?.nodes ?? []
      return nodes.some((node) => node.active.length > 0 || node.queued.length > 0) ? 3000 : false
    },
  })
  const cancel = useMutation({
    mutationFn: (downloaderId?: string) => cancelLanCachePrefetch(downloaderId ? { downloaderId } : {}),
    onSuccess: (res) => {
      toast.success(t('lanCacheCanceledToast', { active: res.canceledActive, queued: res.canceledQueued }))
      void qc.invalidateQueries({ queryKey: queryKeys.lanCacheStatus })
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : t('saveFailed')),
  })
  const retryFailed = useMutation({
    mutationFn: ({ downloaderId, fileIds }: { downloaderId: string; fileIds: string[] }) =>
      prefetchToLanCache({ downloaderId, fileIds }),
    onSuccess: (res) => {
      if (res.queued > 0) {
        toast.success(t('lanCachePrefetchQueued', { queued: res.queued, cached: res.skippedCached }))
      } else if (
        res.skippedCached > 0 &&
        res.skippedActive === 0 &&
        res.skippedTooLarge === 0 &&
        res.skippedUnsupported === 0
      ) {
        toast.info(t('lanCachePrefetchAllCached'))
      } else {
        toast.info(
          t('lanCachePrefetchSkippedSummary', {
            active: res.skippedActive,
            tooLarge: res.skippedTooLarge,
            unsupported: res.skippedUnsupported,
          }),
        )
      }
      void qc.invalidateQueries({ queryKey: queryKeys.lanCacheStatus })
    },
    onError: (err) => toast.error(err instanceof ApiError ? err.message : t('saveFailed')),
  })
  const nodes = statusQuery.data?.nodes ?? []
  const hasRunning = nodes.some((node) => node.active.length > 0 || node.queued.length > 0)

  return (
    <SettingRow
      title={t('lanCacheTitle')}
      description={t('lanCacheHint')}
      action={
        <div className="flex items-center gap-2">
          {hasRunning ? (
            <button
              type="button"
              className={adminButtonClass}
              disabled={cancel.isPending}
              onClick={() => cancel.mutate(undefined)}
            >
              {t('lanCacheCancelAll')}
            </button>
          ) : null}
          <button
            type="button"
            className={adminButtonClass}
            disabled={statusQuery.isFetching}
            onClick={() => void statusQuery.refetch()}
          >
            {t('lanCacheRefresh')}
          </button>
        </div>
      }
      form={
        statusQuery.isLoading ? (
          <p className="text-[13px] text-ink-3">{t('loading')}</p>
        ) : statusQuery.isError ? (
          <p className="text-[13px] text-danger">{t('lanCacheLoadError')}</p>
        ) : nodes.length === 0 ? (
          <p className="text-[13px] text-ink-3">{t('lanCacheEmpty')}</p>
        ) : (
          <div className="space-y-2.5">
            {nodes.map((node) => (
              <div key={node.downloaderId} className="rounded-xl border border-line bg-ground/60 px-3.5 py-2.5 text-[13px]">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-semibold text-ink">{node.nodeName || node.downloaderId.slice(0, 8)}</span>
                  <DotLabel tone={node.lanServe ? 'ok' : 'off'}>
                    {node.lanServe ? node.lanUrl || t('lanDirectPlayOn') : t('lanCacheOffline')}
                  </DotLabel>
                </div>
                {node.lanServe ? (
                  <div className="mt-1.5 space-y-1.5 text-ink-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="tabular-nums">
                        {node.cacheMaxBytes > 0
                          ? t('lanCacheSummary', {
                              count: node.cachedCount,
                              used: formatBytes(node.cacheUsedBytes),
                              max: formatBytes(node.cacheMaxBytes),
                            })
                          : t('lanCacheSummaryUnlimited', {
                              count: node.cachedCount,
                              used: formatBytes(node.cacheUsedBytes),
                            })}
                      </p>
                      {node.prefetchConcurrency && node.prefetchConcurrency > 0 ? (
                        <span className="text-[12px] text-ink-3 tabular-nums">
                          {node.perStorageConcurrency && node.perStorageConcurrency > 0
                            ? t('lanCacheConcurrency', {
                                workers: node.prefetchConcurrency,
                                perStorage: node.perStorageConcurrency,
                              })
                            : t('lanCacheConcurrencyOnly', { workers: node.prefetchConcurrency })}
                        </span>
                      ) : null}
                    </div>
                    {node.active.map((item) => {
                      const pct =
                        item.totalBytes > 0 ? Math.min(100, Math.round((item.downloadedBytes / item.totalBytes) * 100)) : 0
                      return (
                        <div key={item.fileId} className="space-y-1 rounded-lg bg-ground-raise px-2.5 py-1.5">
                          <div className="flex items-center justify-between gap-2 text-[12px]">
                            <span className="truncate font-medium text-ink">{item.fileName}</span>
                            <span className="shrink-0 text-ink-3 tabular-nums">
                              {pct}%{item.speedBps > 0 ? ` · ${formatBytes(item.speedBps)}/s` : ''}
                            </span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-line">
                            <div className="h-full bg-accent transition-all" style={{ width: `${pct}%` }} />
                          </div>
                        </div>
                      )
                    })}
                    {node.queued.length > 0 ? (
                      <p className="text-[12px] text-ink-3">{t('lanCacheQueuedCount', { count: node.queued.length })}</p>
                    ) : null}
                    {node.recentFailed.length > 0 ? (() => {
                      const retryIds = [...new Set(node.recentFailed.map((f) => f.fileId.trim()).filter(Boolean))]
                      const visibleFailures = node.recentFailed.slice(0, 5)
                      const extraFailures = node.recentFailed.length - visibleFailures.length
                      return (
                        <div className="space-y-1.5 rounded-lg border border-danger/25 bg-danger/5 px-2.5 py-2 text-[12px]">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-danger">
                              {t('lanCacheFailedTitle')} ({node.recentFailed.length})
                            </span>
                            {retryIds.length > 0 ? (
                              <button
                                type="button"
                                className={adminButtonClass}
                                disabled={retryFailed.isPending}
                                onClick={() => retryFailed.mutate({ downloaderId: node.downloaderId, fileIds: retryIds })}
                              >
                                {t('lanCacheRetryFailed', { count: retryIds.length })}
                              </button>
                            ) : null}
                          </div>
                          <ul className="space-y-0.5 text-danger/90">
                            {visibleFailures.map((fail) => (
                              <li key={`${fail.fileId}-${fail.failedAt}-${fail.error}`} className="truncate">
                                {fail.fileName} — {fail.error}
                              </li>
                            ))}
                          </ul>
                          {extraFailures > 0 ? (
                            <p className="text-ink-3">{t('lanCacheFailedMore', { count: extraFailures })}</p>
                          ) : null}
                        </div>
                      )
                    })() : null}
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )
      }
    />
  )
}

const PAUSE_LIMIT_STEPS = [5, 10, 15, 30, 60, 120, 240, 480, 720, 1440]

function PauseLimitRow({ settings }: { settings: InstanceSettings }) {
  const { t } = useTranslation()
  const save = useSaveSetting()
  const current = settings.pauseLimitMinutes
  const lower = PAUSE_LIMIT_STEPS.filter((step) => step < current).at(-1)
  const higher = PAUSE_LIMIT_STEPS.find((step) => step > current)
  return (
    <SettingRow
      title={t('pauseLimitTitle')}
      description={t('pauseLimitHint')}
      action={
        <Stepper
          value={
            current % 60 === 0
              ? t('pauseLimitHours', { count: current / 60 })
              : t('pauseLimitMinutes', { count: current })
          }
          label={t('pauseLimitTitle')}
          decreaseLabel={t('pauseLimitDecrease')}
          increaseLabel={t('pauseLimitIncrease')}
          disabled={save.isPending}
          canDecrease={lower !== undefined}
          canIncrease={higher !== undefined}
          onChange={(delta) => {
            const next = delta < 0 ? lower : higher
            if (next !== undefined) save.mutate({ pauseLimitMinutes: next })
          }}
        />
      }
    />
  )
}

function Stepper({
  value,
  label,
  decreaseLabel,
  increaseLabel,
  disabled,
  canDecrease,
  canIncrease,
  onChange,
}: {
  value: ReactNode
  label: string
  decreaseLabel: string
  increaseLabel: string
  disabled: boolean
  canDecrease: boolean
  canIncrease: boolean
  onChange: (delta: -1 | 1) => void
}) {
  const stepClass =
    'inline-flex size-[34px] items-center justify-center text-ink-2 transition-colors hover:bg-glass-hover hover:text-ink disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-3.5'
  return (
    <div className="inline-flex shrink-0 items-center overflow-hidden rounded-[9px] border border-line bg-glass">
      <button
        type="button"
        aria-label={decreaseLabel}
        disabled={!canDecrease || disabled}
        onClick={() => onChange(-1)}
        className={stepClass}
      >
        <Minus aria-hidden="true" />
      </button>
      <output
        aria-label={label}
        className="min-w-9 border-line border-x px-2 text-center font-bold text-[14px] text-ink leading-[34px] tabular-nums"
      >
        {value}
      </output>
      <button
        type="button"
        aria-label={increaseLabel}
        disabled={!canIncrease || disabled}
        onClick={() => onChange(1)}
        className={stepClass}
      >
        <Plus aria-hidden="true" />
      </button>
    </div>
  )
}

function DownloaderOrderRow() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const downloaders = useQuery({ queryKey: queryKeys.downloaderOrder, queryFn: getDownloaderOrder })
  const save = useMutation({
    mutationFn: setDownloaderOrder,
    onSuccess: (saved) => {
      queryClient.setQueryData(queryKeys.downloaderOrder, saved)
      toast.success(t('instanceSaved'))
    },
    onError: () => toast.error(t('instanceSaveFailed')),
  })
  const ordered = downloaders.data?.items ?? []
  const byId = new Map(ordered.map((item) => [item.id, item]))
  const order = ordered.map((item) => item.id)

  function move(index: number, delta: -1 | 1) {
    const next = [...order]
    const [moved] = next.splice(index, 1)
    if (moved === undefined) return
    next.splice(index + delta, 0, moved)
    save.mutate(next)
  }

  const moveClass =
    'inline-flex size-[30px] items-center justify-center rounded-md text-ink-2 transition-colors hover:bg-glass-hover hover:text-ink disabled:pointer-events-none disabled:opacity-35 [&_svg]:size-3.5'

  return (
    <SettingRow
      title={t('downloaderOrderTitle')}
      description={t('downloaderOrderHint')}
      form={
        order.length === 0 ? (
          <p className="text-[13px] text-ink-3">{t('downloaderOrderEmpty')}</p>
        ) : (
          <ol aria-label={t('downloaderOrderTitle')} className="flex flex-col gap-1.5">
            {order.map((id, index) => {
              const downloader = byId.get(id)
              if (!downloader) return null
              const name = nodeName(downloader, t)
              return (
                <li
                  key={id}
                  className="flex items-center gap-3 rounded-[10px] border border-line bg-glass py-1.5 pr-1.5 pl-3"
                >
                  <span className="w-4 text-center font-bold text-[12.5px] text-ink-3 tabular-nums">{index + 1}</span>
                  <span className="min-w-0 flex-1 truncate font-medium text-[13.5px] text-ink">{name}</span>
                  <button
                    type="button"
                    aria-label={t('downloaderOrderUp', { name })}
                    disabled={index === 0 || save.isPending}
                    onClick={() => move(index, -1)}
                    className={moveClass}
                  >
                    <ArrowUp aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    aria-label={t('downloaderOrderDown', { name })}
                    disabled={index === order.length - 1 || save.isPending}
                    onClick={() => move(index, 1)}
                    className={moveClass}
                  >
                    <ArrowDown aria-hidden="true" />
                  </button>
                </li>
              )
            })}
          </ol>
        )
      }
    />
  )
}
