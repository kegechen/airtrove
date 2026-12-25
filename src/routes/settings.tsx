import type { ApiKeyScope, CreatedApiKey, CreatedAppPassword } from '@shared/types/identity'
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import dayjs from 'dayjs'
import { Bell, Copy, Download, KeyRound, Link2, LoaderCircle, Play, Plus, Terminal, Tv, UserRound } from 'lucide-react'
import type { ReactNode } from 'react'
import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { useLocation } from 'react-router'
import { toast } from 'sonner'
import { useAuth } from '@/app/providers/auth'
import { AccountSettings, Row, SettingsCard, settingsButtonClassName } from '@/features/account/account-settings'
import { AdminBar, fromNow } from '@/features/admin/admin-ui'
import { ImportSettings } from '@/features/imports/import-settings'
import { NotificationSettings } from '@/features/notifications/member-notifications'
import {
  createApiKey,
  createAppPassword,
  deleteApiKey,
  deleteAppPassword,
  getStremioAddon,
  listApiKeys,
  listAppPasswords,
  nextPage,
  pagedItems,
  resetStremioAddonToken,
} from '@/shared/api'
import { usePlayerPreferences, useSetDefaultPlayer } from '@/shared/lib/hooks/use-playback-queries'
import { desktopContext } from '@/shared/lib/jellyfin-desktop'
import { PLAYER_NAMES, PLAYERS } from '@/shared/lib/players'
import { queryKeys } from '@/shared/lib/query-keys'
import { cn } from '@/shared/lib/utils'
import { Button } from '@/shared/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/shared/ui/dialog'
import { Input } from '@/shared/ui/input'
import { LoadMore } from '@/shared/ui/load-more'

type SettingsSectionId = 'players' | 'imports' | 'notify' | 'me'

const SECTIONS: Array<{ id: SettingsSectionId; labelKey: string; icon: typeof Tv }> = [
  { id: 'players', labelKey: 'settingsPlayers', icon: Tv },
  { id: 'imports', labelKey: 'settingsImports', icon: Download },
  { id: 'notify', labelKey: 'notifyTitle', icon: Bell },
  { id: 'me', labelKey: 'accountTitle', icon: UserRound },
]

export function SettingsPage() {
  const { t } = useTranslation()
  const { hash } = useLocation()
  const current = SECTIONS.find((section) => `#${section.id}` === hash)?.id ?? 'players'
  return (
    <>
      <AdminBar title={t('settings')} />
      <main className="grid w-full min-w-0 max-w-[1180px] gap-8 px-4 pt-5 pb-14 sm:px-8 lg:grid-cols-[220px_minmax(0,1fr)] lg:gap-12 lg:px-[56px]">
        <nav
          aria-label={t('settings')}
          className="x-scroller -mx-4 flex gap-0.5 overflow-x-auto px-4 lg:sticky lg:top-[84px] lg:mx-0 lg:flex-col lg:self-start lg:overflow-visible lg:px-0"
        >
          {SECTIONS.map(({ id, labelKey, icon: Icon }) => (
            <a
              key={id}
              href={`#${id}`}
              aria-current={id === current ? 'page' : undefined}
              className={cn(
                'flex shrink-0 items-center gap-2.5 rounded-[10px] px-3 py-[9px] font-medium text-[15px] text-ink-2 transition-colors hover:text-ink [&_svg]:size-4',
                id === current && 'bg-glass-hover text-ink',
              )}
            >
              <Icon aria-hidden="true" />
              {t(labelKey)}
            </a>
          ))}
        </nav>
        <div className="min-w-0">
          <SettingsSection id="players" title={t('settingsPlayers')} description={t('settingsPlayersDescription')}>
            <PlayerSettings />
          </SettingsSection>
          <SettingsSection id="imports" title={t('settingsImports')} description={t('settingsImportsDescription')}>
            <ImportSettings />
          </SettingsSection>
          <SettingsSection id="notify" title={t('notifyTitle')} description={t('notifyMemberLead')}>
            <NotificationSettings />
          </SettingsSection>
          <SettingsSection id="me" title={t('accountTitle')}>
            <AccountSettings />
            <AdminApiKeysSection />
          </SettingsSection>
        </div>
      </main>
    </>
  )
}

function SettingsSection({
  id,
  title,
  description,
  children,
}: {
  id: SettingsSectionId
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="mb-12 scroll-mt-[84px]">
      <h2 id={`${id}-title`} className="font-bold text-[22px] text-ink">
        {title}
      </h2>
      {description ? <p className="mt-1.5 max-w-[66ch] text-[14px] text-ink-3 leading-[1.6]">{description}</p> : null}
      <div className="mt-[18px] grid gap-3">{children}</div>
    </section>
  )
}

const smallButtonClassName = settingsButtonClassName

function CopyField({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }) {
  const { t } = useTranslation()
  return (
    <span className="flex h-[38px] min-w-0 max-w-full items-center gap-2 rounded-[10px] border border-line bg-ground/50 pr-1.5 pl-3.5">
      <input
        readOnly
        aria-label={label}
        value={value}
        onFocus={(event) => event.target.select()}
        className="w-[min(300px,52vw)] min-w-0 truncate bg-transparent font-medium font-mono text-base mouse:text-[13px] text-ink outline-none"
      />
      <button type="button" className={smallButtonClassName} onClick={onCopy} disabled={!value}>
        <Copy aria-hidden="true" />
        {t('copy')}
      </button>
    </span>
  )
}

async function copyText(value: string, done: string) {
  await navigator.clipboard.writeText(value)
  toast.success(done)
}

function PlayerSettings() {
  const { t } = useTranslation()
  const serverAddress = `${window.location.origin}/jellyfin`
  return (
    <>
      <SettingsCard>
        <Row
          icon={<Link2 />}
          title={t('jellyfinServerAddress')}
          actions={
            <CopyField
              label={t('jellyfinServerAddress')}
              value={serverAddress}
              onCopy={() => void copyText(serverAddress, t('copied'))}
            />
          }
        >
          {t('settingsServerAddressHint')}
        </Row>
        <AppPasswords />
      </SettingsCard>
      <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {PLAYER_APPS.map((app) => (
          <li key={app.name} className="rounded-xl bg-glass p-3.5 text-[13px] text-ink-3 leading-[1.5]">
            <b className="mb-1 block font-semibold text-[14px] text-ink">{app.name ?? t(app.nameKey)}</b>
            {t(app.stepsKey)}
          </li>
        ))}
      </ul>
      <SettingsCard>
        <StremioRow />
        <DefaultPlayerRow />
      </SettingsCard>
    </>
  )
}

const PLAYER_APPS: Array<{ name?: string; nameKey: string; stepsKey: string }> = [
  { name: 'Infuse', nameKey: '', stepsKey: 'settingsAppInfuse' },
  { name: 'VidHub / Swiftfin / Findroid', nameKey: '', stepsKey: 'settingsAppJellyfin' },
  { nameKey: 'settingsAppTvBox', stepsKey: 'settingsAppTvBoxSteps' },
  { name: 'Stremio', nameKey: '', stepsKey: 'settingsAppStremio' },
]

function AppPasswords() {
  const { t, i18n } = useTranslation()
  const { user } = useAuth()
  const queryClient = useQueryClient()
  const appPasswords = useInfiniteQuery({
    queryKey: queryKeys.appPasswords,
    queryFn: ({ pageParam }) => listAppPasswords(pageParam),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    select: pagedItems,
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.appPasswords })
  const revoke = useMutation({
    mutationFn: deleteAppPassword,
    onSuccess: async () => {
      await refresh()
      toast.success(t('appPasswordRevoked'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('appPasswordRevokeFailed')),
  })

  return (
    <>
      <Row icon={<KeyRound />} title={t('settingsAppPasswords')} actions={<NewAppPasswordDialog onCreated={refresh} />}>
        {t('settingsAppPasswordsHint', { name: user.name })}
      </Row>
      {(appPasswords.data?.items ?? []).map((item) => (
        <Row
          key={item.id}
          title={item.name}
          actions={
            <button
              type="button"
              className={smallButtonClassName}
              onClick={() => revoke.mutate(item.id)}
              disabled={revoke.isPending && revoke.variables === item.id}
            >
              {revoke.isPending && revoke.variables === item.id ? (
                <LoaderCircle className="animate-spin" aria-hidden="true" />
              ) : null}
              {t('revoke')}
            </button>
          }
        >
          {item.lastUsedAt
            ? t('settingsAppPasswordUsed', { when: fromNow(item.lastUsedAt, i18n.language) })
            : t('appPasswordNeverUsed')}
        </Row>
      ))}
      {appPasswords.data?.items.length === 0 ? <Row title={t('noAppPasswords')} /> : null}
      <LoadMore list={appPasswords} className="mt-3" />
    </>
  )
}

function NewAppPasswordDialog({ onCreated }: { onCreated: () => Promise<unknown> }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [created, setCreated] = useState<CreatedAppPassword | null>(null)
  const create = useMutation({
    mutationFn: () => createAppPassword(name.trim()),
    onSuccess: async (result) => {
      setCreated(result)
      await onCreated()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('appPasswordCreateFailed')),
  })

  function changeOpen(next: boolean) {
    setOpen(next)
    if (!next) {
      setName('')
      setCreated(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<button type="button" className={smallButtonClassName} />}>
        <Plus aria-hidden="true" />
        {t('settingsNewAppPassword')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {created ? t('appPasswordCreated', { name: created.name }) : t('settingsNewAppPasswordTitle')}
          </DialogTitle>
          <DialogDescription>{created ? t('appPasswordShownOnce') : t('settingsNewAppPasswordHint')}</DialogDescription>
        </DialogHeader>
        {created ? (
          <>
            <CopyField
              label={t('settingsAppPasswords')}
              value={created.password}
              onCopy={() => void copyText(created.password, t('copied'))}
            />
            <DialogFooter>
              <Button type="button" onClick={() => changeOpen(false)}>
                {t('done')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (!name.trim() || create.isPending) return
              create.mutate()
            }}
          >
            <Input
              aria-label={t('appPasswordName')}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('appPasswordNamePlaceholder')}
              maxLength={100}
              autoFocus
            />
            <DialogFooter>
              <Button type="submit" disabled={!name.trim() || create.isPending}>
                {create.isPending ? <LoaderCircle className="animate-spin" /> : null}
                {t('generateAppPassword')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}

function StremioRow() {
  const { t } = useTranslation()
  const queryClient = useQueryClient()
  const addon = useQuery({ queryKey: queryKeys.stremioAddon, queryFn: getStremioAddon })
  const reset = useMutation({
    mutationFn: resetStremioAddonToken,
    onSuccess: (install) => {
      queryClient.setQueryData(queryKeys.stremioAddon, install)
      toast.success(t('stremioResetDone'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('stremioResetFailed')),
  })
  const install = addon.data
  return (
    <Row
      icon={<Tv />}
      title={t('stremioAddon')}
      actions={
        <>
          <CopyField
            label={t('stremioManifestUrl')}
            value={install?.manifestUrl ?? ''}
            onCopy={() => install && void copyText(install.manifestUrl, t('stremioLinkCopied'))}
          />
          <button
            type="button"
            className={smallButtonClassName}
            onClick={() => reset.mutate()}
            disabled={!install || reset.isPending}
          >
            {reset.isPending ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
            {t('stremioReset')}
          </button>
        </>
      }
    >
      {t('settingsStremioHint')}
    </Row>
  )
}

function DefaultPlayerRow() {
  const { t } = useTranslation()
  const preferences = usePlayerPreferences()
  const setDefault = useSetDefaultPlayer()
  const value = preferences.data?.defaultPlayer ?? 'web'
  return (
    <Row
      icon={<Play />}
      title={t('settingsDefaultPlayer')}
      actions={
        <fieldset className="inline-flex rounded-[10px] bg-glass p-[3px]" disabled={!preferences.data}>
          <legend className="sr-only">{t('settingsDefaultPlayer')}</legend>
          {PLAYERS.map((player) => (
            <label
              key={player}
              className={cn(
                'grid h-8 cursor-pointer place-items-center rounded-lg px-3.5 font-semibold text-[13px] text-ink-2 transition-colors hover:text-ink has-focus-visible:outline-2 has-focus-visible:outline-brand',
                value === player && 'bg-glass-hover text-ink',
              )}
            >
              <input
                type="radio"
                name="default-player"
                value={player}
                checked={value === player}
                onChange={() => setDefault.mutate(player)}
                className="sr-only"
              />
              {player === 'web' ? t('settingsPlayerBrowser', { context: desktopContext() }) : PLAYER_NAMES[player]}
            </label>
          ))}
        </fieldset>
      }
    >
      {t('settingsDefaultPlayerHint', { context: desktopContext() })}
    </Row>
  )
}

const API_KEY_EXPIRY_CHOICES: Array<{ value: string; days: number | null }> = [
  { value: 'never', days: null },
  { value: '30', days: 30 },
  { value: '90', days: 90 },
  { value: '365', days: 365 },
]

function AdminApiKeysSection() {
  const { user } = useAuth()
  if (user.role !== 'admin') return null
  return (
    <SettingsCard>
      <ApiKeys />
    </SettingsCard>
  )
}

function ApiKeys() {
  const { t, i18n } = useTranslation()
  const queryClient = useQueryClient()
  const apiKeys = useInfiniteQuery({
    queryKey: queryKeys.apiKeys,
    queryFn: ({ pageParam }) => listApiKeys(pageParam),
    initialPageParam: 1,
    getNextPageParam: nextPage,
    select: pagedItems,
  })
  const refresh = () => queryClient.invalidateQueries({ queryKey: queryKeys.apiKeys })
  const revoke = useMutation({
    mutationFn: deleteApiKey,
    onSuccess: async () => {
      await refresh()
      toast.success(t('apiKeyRevoked'))
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('apiKeyRevokeFailed')),
  })

  return (
    <>
      <Row icon={<Terminal />} title={t('settingsApiKeys')} actions={<NewApiKeyDialog onCreated={refresh} />}>
        {t('settingsApiKeysHint')}
      </Row>
      {(apiKeys.data?.items ?? []).map((item) => {
        const expired = item.expiresAt !== null && Date.parse(item.expiresAt) <= Date.now()
        const usageLabel = item.lastUsedAt
          ? t('settingsAppPasswordUsed', { when: fromNow(item.lastUsedAt, i18n.language) })
          : t('apiKeyNeverUsed')
        return (
          <Row
            key={item.id}
            title={item.name}
            actions={
              <button
                type="button"
                className={smallButtonClassName}
                onClick={() => revoke.mutate(item.id)}
                disabled={revoke.isPending && revoke.variables === item.id}
              >
                {revoke.isPending && revoke.variables === item.id ? (
                  <LoaderCircle className="animate-spin" aria-hidden="true" />
                ) : null}
                {t('revoke')}
              </button>
            }
          >
            <span className="font-mono text-[12px]">{`${item.prefix}…`}</span>
            {` · ${t(`apiKeyScope_${item.scope}`)} · `}
            {item.expiresAt === null ? (
              t('apiKeyExpiryNever')
            ) : expired ? (
              <span className="text-danger">{t('apiKeyExpired')}</span>
            ) : (
              t('apiKeyExpiresOn', { date: dayjs(item.expiresAt).format('YYYY-MM-DD') })
            )}
            {` · ${usageLabel}`}
          </Row>
        )
      })}
      {apiKeys.error ? (
        <Row title={apiKeys.error instanceof Error ? apiKeys.error.message : t('apiKeyCreateFailed')} />
      ) : null}
      {!apiKeys.error && apiKeys.data?.items.length === 0 ? <Row title={t('noApiKeys')} /> : null}
      <LoadMore list={apiKeys} className="mt-3" />
    </>
  )
}

function NewApiKeyDialog({ onCreated }: { onCreated: () => Promise<unknown> }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState('')
  const [scope, setScope] = useState<ApiKeyScope>('full')
  const [expiry, setExpiry] = useState('never')
  const [created, setCreated] = useState<CreatedApiKey | null>(null)
  const create = useMutation({
    mutationFn: () => {
      const expiresInDays = API_KEY_EXPIRY_CHOICES.find((choice) => choice.value === expiry)?.days ?? null
      return createApiKey({ name: name.trim(), scope, expiresInDays })
    },
    onSuccess: async (result) => {
      setCreated(result)
      await onCreated()
    },
    onError: (error) => toast.error(error instanceof Error ? error.message : t('apiKeyCreateFailed')),
  })

  function changeOpen(next: boolean) {
    setOpen(next)
    if (!next) {
      setName('')
      setScope('full')
      setExpiry('never')
      setCreated(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogTrigger render={<button type="button" className={smallButtonClassName} />}>
        <Plus aria-hidden="true" />
        {t('settingsNewApiKey')}
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {created ? t('apiKeyCreated', { name: created.name }) : t('settingsNewApiKeyTitle')}
          </DialogTitle>
          <DialogDescription>{created ? t('apiKeyShownOnce') : t('settingsNewApiKeyHint')}</DialogDescription>
        </DialogHeader>
        {created ? (
          <>
            <CopyField
              label={t('settingsApiKeys')}
              value={created.token}
              onCopy={() => void copyText(created.token, t('copied'))}
            />
            <DialogFooter>
              <Button type="button" onClick={() => changeOpen(false)}>
                {t('done')}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <form
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault()
              if (!name.trim() || create.isPending) return
              create.mutate()
            }}
          >
            <Input
              aria-label={t('apiKeyName')}
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder={t('apiKeyNamePlaceholder')}
              maxLength={100}
              autoFocus
            />
            <fieldset className="grid gap-2">
              <legend className="font-medium text-[13px] text-ink-2">{t('apiKeyScope')}</legend>
              <div className="grid grid-cols-2 gap-2">
                {(['full', 'read'] as const).map((option) => (
                  <label
                    key={option}
                    className={cn(
                      'flex cursor-pointer items-center justify-center rounded-[10px] border border-line px-3 py-2 font-medium text-[13px] text-ink-2 transition-colors hover:text-ink has-focus-visible:outline-2 has-focus-visible:outline-brand',
                      scope === option && 'border-brand bg-brand/10 text-ink',
                    )}
                  >
                    <input
                      type="radio"
                      name="api-key-scope"
                      value={option}
                      checked={scope === option}
                      onChange={() => setScope(option)}
                      className="sr-only"
                    />
                    {t(`apiKeyScope_${option}`)}
                  </label>
                ))}
              </div>
            </fieldset>
            <fieldset className="grid gap-2">
              <legend className="font-medium text-[13px] text-ink-2">{t('apiKeyExpiry')}</legend>
              <div className="grid grid-cols-4 gap-2">
                {API_KEY_EXPIRY_CHOICES.map((choice) => (
                  <label
                    key={choice.value}
                    className={cn(
                      'flex cursor-pointer items-center justify-center rounded-[10px] border border-line px-2 py-2 font-medium text-[13px] text-ink-2 transition-colors hover:text-ink has-focus-visible:outline-2 has-focus-visible:outline-brand',
                      expiry === choice.value && 'border-brand bg-brand/10 text-ink',
                    )}
                  >
                    <input
                      type="radio"
                      name="api-key-expiry"
                      value={choice.value}
                      checked={expiry === choice.value}
                      onChange={() => setExpiry(choice.value)}
                      className="sr-only"
                    />
                    {choice.days === null ? t('apiKeyExpiryNever') : t('apiKeyExpiryDays', { days: choice.days })}
                  </label>
                ))}
              </div>
            </fieldset>
            <DialogFooter>
              <Button type="submit" disabled={!name.trim() || create.isPending}>
                {create.isPending ? <LoaderCircle className="animate-spin" /> : null}
                {t('generateApiKey')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
