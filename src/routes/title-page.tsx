import { buildTmdbMediaKey } from '@shared/media-key'
import type { MediaDetails } from '@shared/types/metadata'
import type { PlaybackState } from '@shared/types/shelf'
import type { FilmMatchRef } from '@shared/types/subscriptions'
import type { MediaExtras, MediaVersion, TitleAvailability } from '@shared/types/views'
import {
  ArrowLeft,
  ChevronDown,
  Clock3,
  Cloud,
  Download,
  Ellipsis,
  Globe,
  HardDriveDownload,
  ListPlus,
  Play,
  Search,
  Star,
  Video,
} from 'lucide-react'
import { useQueryClient } from '@tanstack/react-query'
import type { ComponentProps, ReactNode } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useLocation, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { GlobalSearchTrigger } from '@/app/app-shell/global-search'
import { TopbarActions } from '@/app/app-shell/topbar-actions'
import { getTmdbLanguage } from '@/app/i18n'
import { useAuth } from '@/app/providers/auth'
import { AddToPlaylistDialog } from '@/features/collections/playlist-dialogs'
import { RequestRefusal, useRequestComposer } from '@/features/requests/request-composer'
import { mediaFailureMessage } from '@/features/requests/request-status'
import { ExternalRatings } from '@/features/title/external-ratings'
import { FilmMatchDialog } from '@/features/title/film-match-dialog'
import { PlaySplit } from '@/features/title/play-split'
import { Poster, Rail } from '@/features/title/poster'
import { mediaResource, SaveMarkIcon, SaveMarkMenu, saveMarkLabel } from '@/features/title/save-mark'
import { getPrimaryTrailer, VideoPlayerDialog } from '@/features/title/trailer-dialog'
import { ApiError, prefetchToLanCache } from '@/shared/api'
import { useTitleAvailability } from '@/shared/lib/hooks/use-availability-queries'
import { useMediaDetails, useMediaExtras } from '@/shared/lib/hooks/use-media-queries'
import { usePlayback } from '@/shared/lib/hooks/use-playback-queries'
import { desktopContext } from '@/shared/lib/jellyfin-desktop'
import { routeMediaPreview } from '@/shared/lib/media-preview'
import { openExternal } from '@/shared/lib/open-external'
import { techLabel } from '@/shared/lib/playability'
import { queryKeys } from '@/shared/lib/query-keys'
import { getMediaReleaseSearchContext } from '@/shared/lib/release-search-context'
import {
  canPlayInBrowser,
  percent,
  qualityLabel,
  resolutionLabel,
  sourceLabel,
  type TitleAction,
  titleAction,
} from '@/shared/lib/title-action'
import { cn, formatBytes } from '@/shared/lib/utils'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/shared/ui/dropdown-menu'
import { ReleaseSearchRunDialog } from '@/shared/ui/release-search-run-dialog'
import { Skeleton } from '@/shared/ui/skeleton'
import { TextExcerpt } from '@/shared/ui/text-excerpt'

export function watchPath(tmdbId: number, versionId?: string): string {
  return `/watch/movie/${tmdbId}${versionId ? `?file=${encodeURIComponent(versionId)}` : ''}`
}

export function formatRuntime(runtime: string, t: (key: string, options?: Record<string, unknown>) => string): string {
  const match = runtime.match(/^(?:(\d+)h)?\s*(?:(\d+)m)?$/)
  if (!match || (!match[1] && !match[2])) return runtime
  const hours = Number(match[1] ?? 0)
  const minutes = Number(match[2] ?? 0)
  if (hours && minutes) return t('runtimeHoursMinutes', { hours, minutes })
  return hours ? t('runtimeHours', { hours }) : t('runtimeMinutes', { minutes })
}

export function stageImage(url: string): string {
  return url.replace(/\/t\/p\/w\d+\//, '/t/p/w1280/')
}

export function mergeMediaExtras(media: MediaDetails, extras: MediaExtras | undefined): MediaDetails {
  if (!extras) return media
  return {
    ...media,
    collection: extras.collection ?? media.collection,
    directorFilms: extras.directorFilms.length > 0 ? extras.directorFilms : media.directorFilms,
    externalRatings: extras.externalRatings.length > 0 ? extras.externalRatings : media.externalRatings,
    logoUrl: extras.logoUrl ?? media.logoUrl,
    title: extras.title ?? media.title,
  }
}

export function MovieTitlePage() {
  const { id } = useParams()
  const { i18n, t } = useTranslation()
  const tmdbId = Number(id)
  const valid = Number.isInteger(tmdbId) && tmdbId > 0
  const language = getTmdbLanguage(i18n.language)
  const { state } = useLocation()
  const preview = useMemo(() => routeMediaPreview(state, 'movie', tmdbId), [state, tmdbId])
  const details = useMediaDetails('movie', tmdbId, language, 'US', preview)
  const readyForExtras = Boolean(details.data && details.data.id === tmdbId && !details.isPlaceholderData)
  const extras = useMediaExtras('movie', tmdbId, language, {
    enabled: readyForExtras,
    context: details.data?.extrasContext,
  })
  const availability = useTitleAvailability(valid ? buildTmdbMediaKey('movie', tmdbId) : null)
  const merged = details.data ? mergeMediaExtras(details.data, readyForExtras ? extras.data : undefined) : null
  const resetKey = `movie:${tmdbId}:${language}`
  const lockable = !details.isPlaceholderData || details.placeholderLanguage === language
  const { media, onTitlePainted } = useStableTitle(merged, resetKey, lockable)
  const [filmMatchOpen, setFilmMatchOpen] = useState(false)

  if (!valid || (!media && !details.isLoading)) {
    const filmMatches = availability.data?.filmMatches
    return (
      <div className="relative grid min-h-[60vh] place-items-center px-4 pt-16 text-ink-2">
        <TopBar />
        <div className="flex flex-col items-center gap-3">
          <span>{mediaFailureMessage(details.error, t) ?? t('mediaNotFound')}</span>
          {filmMatches?.length ? (
            <button
              type="button"
              className="rounded-lg border border-line px-3 py-1.5 font-medium text-[14px] text-ink hover:border-ink/30"
              onClick={() => setFilmMatchOpen(true)}
            >
              {t('filmMatchWrongMovie')}
            </button>
          ) : null}
        </div>
        {filmMatches?.length ? (
          <FilmMatchDialog
            kind="movie"
            currentId={valid ? tmdbId : 0}
            filmMatches={filmMatches}
            open={filmMatchOpen}
            onOpenChange={setFilmMatchOpen}
          />
        ) : null}
      </div>
    )
  }

  return (
    <div className="pb-16">
      {media ? (
        <TitleStage
          key={resetKey}
          media={media}
          availability={availability.data ?? undefined}
          availabilityLoading={availability.isLoading}
          logoPending={extras.isPending}
          onTitlePainted={onTitlePainted}
        />
      ) : (
        <StageSkeleton />
      )}
      {media && !details.isPlaceholderData ? <TitleRows media={media} /> : null}
    </div>
  )
}

export function TopBar() {
  const navigate = useNavigate()
  const { t } = useTranslation()
  return (
    <header className="absolute inset-x-0 top-0 z-20 flex h-16 items-center gap-3 px-4 sm:px-8">
      <button
        type="button"
        onClick={() => navigate(-1)}
        aria-label={t('back')}
        className="grid size-[38px] shrink-0 place-items-center rounded-full bg-ground/45 text-ink backdrop-blur-[12px] transition-colors hover:bg-ground/60"
      >
        <ArrowLeft className="size-[18px]" strokeWidth={1.8} />
      </button>
      <span className="flex-1" />
      <GlobalSearchTrigger className="hidden w-[320px] md:inline-flex" />
      <GlobalSearchTrigger compact className="md:hidden" />
      <TopbarActions />
    </header>
  )
}

function TitleStage({
  media,
  availability,
  availabilityLoading,
  logoPending,
  onTitlePainted,
}: {
  media: MediaDetails
  availability: TitleAvailability | undefined
  availabilityLoading: boolean
  logoPending: boolean
  onTitlePainted: (title: string) => void
}) {
  const { t } = useTranslation()
  const { refusalFor } = useRequestComposer()
  const [versionId, setVersionId] = useState<string | null>(null)
  const [trailerOpen, setTrailerOpen] = useState(false)
  const action = titleAction(availability, versionId)
  const playable = action.kind === 'play' || action.kind === 'playExternal'
  const playback = usePlayback(playable ? { kind: 'movie', tmdbId: media.id } : null)
  const trailer = getPrimaryTrailer(media)
  const best = availability?.versions[0]

  return (
    <section
      data-theme="dark"
      className="relative isolate flex min-h-[80vh] items-end overflow-x-clip bg-ground px-4 pb-8 sm:min-h-[88vh] sm:px-[56px] sm:pb-[56px]"
    >
      {media.backdropUrl ? (
        <div
          aria-hidden="true"
          className="absolute inset-0 -z-20 animate-[stage-reveal_1.6s_cubic-bezier(0.22,1,0.36,1)_both] bg-center bg-cover bg-no-repeat max-sm:bg-[62%_center]"
          style={{ backgroundImage: `url(${stageImage(media.backdropUrl)})` }}
        />
      ) : null}
      <div
        aria-hidden="true"
        className="absolute inset-0 -z-10 bg-[linear-gradient(0deg,var(--ground),var(--ground)_30%,color-mix(in_srgb,var(--ground)_82%,transparent)_55%,color-mix(in_srgb,var(--ground)_15%,transparent)_85%)] sm:bg-[linear-gradient(90deg,color-mix(in_srgb,var(--ground)_92%,transparent),color-mix(in_srgb,var(--ground)_60%,transparent)_38%,transparent_70%),linear-gradient(0deg,var(--ground),color-mix(in_srgb,var(--ground)_55%,transparent)_26%,transparent_55%)]"
      />
      <TopBar />
      <div className="w-full max-w-[620px]">
        <h1 className="mb-[18px] sm:mb-[26px]">
          <StageTitle
            media={media}
            logoPending={logoPending}
            onPainted={onTitlePainted}
            logoClassName="max-h-[120px] w-[72%] sm:max-h-[170px] sm:w-[min(440px,80%)]"
          />
        </h1>

        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1.5 font-medium text-[15px] text-ink-2 tabular-nums">
          {media.releaseYear ? <span>{media.releaseYear}</span> : null}
          {media.genres.length ? <span>{media.genres.slice(0, 2).join(' · ')}</span> : null}
          {media.runtime ? <span>{formatRuntime(media.runtime, t)}</span> : null}
          {media.rating ? (
            <span className="inline-flex items-center gap-1.5 text-ink">
              <Star className="size-[15px] fill-in-flight text-in-flight" aria-hidden="true" />
              {media.rating.toFixed(1)}
            </span>
          ) : null}
          <ExternalRatings ratings={media.externalRatings} />
          {best?.quality.resolution === '2160p' ? <QualityBadge>4K</QualityBadge> : null}
        </div>

        <div className="mt-[26px] flex items-start gap-2 sm:items-center sm:gap-3">
          <PrimaryAction media={media} action={action} loading={availabilityLoading} playback={playback.data} />
          <SaveMarkMenu
            item={mediaResource(media)}
            trigger={(status) => (
              <ActionSibling label={saveMarkLabel(status, t)} pressed={status !== 'none'}>
                <SaveMarkIcon status={status} className="size-[22px]" />
              </ActionSibling>
            )}
          />
          {trailer ? (
            <ActionSibling label={t('trailer')} className="max-sm:hidden" onClick={() => setTrailerOpen(true)}>
              <Video className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
            </ActionSibling>
          ) : null}
          <MoreMenu
            media={media}
            inLibrary={availability?.state === 'available'}
            filmMatches={availability?.filmMatches}
          />
        </div>
        <RequestRefusal message={refusalFor({ mediaKey: buildTmdbMediaKey('movie', media.id) })} className="mt-3" />

        {(action.kind === 'play' || action.kind === 'playExternal') && availability ? (
          <VersionChips versions={availability.versions} selected={action.version} onSelect={setVersionId} />
        ) : null}

        {media.overview ? (
          <TextExcerpt
            text={media.overview}
            title={media.title}
            label={t('textExcerptLabel')}
            className="mt-6 max-w-[60ch]"
            textClassName="text-[15px] leading-[1.65] max-sm:line-clamp-2 sm:text-[17px]"
          />
        ) : null}

        <Credits media={media} />
      </div>
      {trailerOpen && trailer ? <VideoPlayerDialog video={trailer} onClose={() => setTrailerOpen(false)} /> : null}
    </section>
  )
}

const LOGO_PATIENCE_MS = 2500

export function useStableTitle(media: MediaDetails | null, resetKey: string, lockable = true) {
  const [locked, setLocked] = useState<{ key: string; title: string } | null>(null)
  useEffect(() => {
    setLocked((current) => (current && current.key !== resetKey ? null : current))
  }, [resetKey])
  const onTitlePainted = useCallback(
    (title: string) => {
      if (!lockable) return
      setLocked((current) => (current?.key === resetKey ? current : { key: resetKey, title }))
    },
    [lockable, resetKey],
  )
  const stable = media && locked?.key === resetKey ? { ...media, title: locked.title } : media
  return { media: stable, onTitlePainted }
}

export function StageTitle({
  media,
  logoPending,
  logoClassName,
  onPainted,
}: {
  media: Pick<MediaDetails, 'title' | 'logoUrl'>
  logoPending: boolean
  logoClassName: string
  onPainted?: (title: string) => void
}) {
  const [loaded, setLoaded] = useState<string | null>(null)
  const [failed, setFailed] = useState<string | null>(null)
  const [impatient, setImpatient] = useState(false)
  useEffect(() => {
    if (!logoPending) return
    const timer = setTimeout(() => setImpatient(true), LOGO_PATIENCE_MS)
    return () => clearTimeout(timer)
  }, [logoPending])

  const waiting = logoPending && !impatient
  useEffect(() => {
    if (!waiting) onPainted?.(media.title)
  }, [waiting, media.title, onPainted])
  const logo = !waiting && media.logoUrl && failed !== media.logoUrl ? media.logoUrl : null
  if (logo) {
    return (
      <img
        key={logo}
        src={logo}
        alt={media.title}
        onLoad={() => setLoaded(logo)}
        onError={() => setFailed(logo)}
        className={cn(
          'block object-contain object-bottom-left drop-shadow-[0_4px_24px_color-mix(in_srgb,var(--shadow)_50%,transparent)] transition-opacity duration-300',
          loaded === logo ? 'opacity-100' : 'opacity-0',
          logoClassName,
        )}
      />
    )
  }
  if (waiting) {
    return (
      <span className="block h-[72px] sm:h-[104px]">
        <span className="sr-only">{media.title}</span>
      </span>
    )
  }
  return (
    <span className="block font-bold text-[44px] text-ink leading-[1.05] tracking-[-0.02em] sm:text-[64px]">
      {media.title}
    </span>
  )
}

export function QualityBadge({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex h-[22px] items-center rounded-[5px] border border-ink-3/60 px-1.5 font-bold text-[11px] text-ink-2 tracking-wide">
      {children}
    </span>
  )
}

export const primaryClassName =
  'inline-flex h-[52px] min-w-0 items-center justify-center gap-2.5 rounded-xl px-6 font-bold text-[17px] leading-none whitespace-nowrap transition max-sm:flex-1 max-sm:px-3.5 sm:pr-[30px]'
export const brandClassName =
  'bg-brand text-brand-ink shadow-[0_0_32px_color-mix(in_srgb,var(--brand)_18%,transparent)] hover:brightness-105 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand'
export const quietClassName = 'bg-glass-hover text-ink backdrop-blur-xl'

function PrimaryAction({
  media,
  action,
  loading,
  playback,
}: {
  media: MediaDetails
  action: TitleAction
  loading: boolean
  playback: PlaybackState | undefined
}) {
  const { t } = useTranslation()
  const { requestItem, pending } = useRequestComposer()

  if (loading) return <Skeleton className="h-[52px] w-40 rounded-xl max-sm:flex-1" />

  switch (action.kind) {
    case 'play':
    case 'playExternal':
      return (
        <PlaySplit
          version={action.version}
          webPlayable={action.kind === 'play'}
          watchHref={watchPath(media.id, action.version.id)}
          playback={playback}
        />
      )
    case 'playNow': {
      const share = percent(action.progress)
      return (
        <Link to={watchPath(media.id)} title={t('titlePlayNowHint')} className={cn(primaryClassName, brandClassName)}>
          <Play className="size-5 shrink-0 fill-current" aria-hidden="true" />
          <span className="truncate tabular-nums">{share ? `${t('titlePlayNow')} · ${share}` : t('titlePlayNow')}</span>
          {action.progress !== null ? (
            <span
              className="relative h-1 w-24 shrink-0 overflow-hidden rounded-sm bg-brand-ink/20 max-sm:hidden"
              aria-hidden="true"
            >
              <span
                className="absolute inset-y-0 left-0 bg-brand-ink"
                style={{ width: `${Math.round(action.progress * 100)}%` }}
              />
            </span>
          ) : null}
        </Link>
      )
    }
    case 'arriving': {
      const share = percent(action.progress)
      return (
        <span title={t('titleArrivingHint')} className={cn(primaryClassName, quietClassName)}>
          <Download className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
          <span className="truncate tabular-nums">
            {share ? `${t('titleArriving')} · ${share}` : t('titleArriving')}
          </span>
        </span>
      )
    }
    case 'awaitingApproval':
      return (
        <span title={t('titleAwaitingApprovalHint')} className={cn(primaryClassName, quietClassName)}>
          <Clock3 className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
          {t('titleAwaitingApproval')}
        </span>
      )
    case 'awaitingRelease':
      return (
        <span title={t('titleAwaitingReleaseHint')} className={cn(primaryClassName, quietClassName)}>
          <Clock3 className="size-5 shrink-0" strokeWidth={1.8} aria-hidden="true" />
          {t('titleAwaitingRelease')}
        </span>
      )
    default:
      return (
        <button
          type="button"
          disabled={pending}
          onClick={() =>
            requestItem(
              { mediaKey: buildTmdbMediaKey('movie', media.id), kind: 'movie', title: media.title },
              { inline: true },
            )
          }
          className={cn(primaryClassName, brandClassName, 'disabled:opacity-70')}
        >
          <Download className="size-5 shrink-0" strokeWidth={2} aria-hidden="true" />
          {t('titleGet')}
        </button>
      )
  }
}

export function ActionSibling({
  label,
  pressed,
  className,
  children,
  ...props
}: {
  label: string
  pressed?: boolean
  className?: string
  children: ReactNode
} & Omit<ComponentProps<'button'>, 'children'>) {
  return (
    <span className={cn('flex shrink-0 flex-col items-center gap-1.5', className)}>
      <button
        type="button"
        aria-label={label}
        title={label}
        {...props}
        className={cn(
          'grid size-[52px] place-items-center rounded-xl bg-glass text-ink-2 backdrop-blur-xl transition-colors hover:bg-glass-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-brand',
          pressed && 'bg-glass-hover text-ink',
        )}
      >
        {children}
      </button>
      <span className="font-semibold text-[11px] text-ink-2 sm:hidden" aria-hidden="true">
        {label}
      </span>
    </span>
  )
}

export function MoreMenu({
  media,
  inLibrary = false,
  seasonNumber,
  filmMatches,
  children,
}: {
  media: MediaDetails
  inLibrary?: boolean
  seasonNumber?: number
  filmMatches?: FilmMatchRef[]
  children?: ReactNode
}) {
  const { t } = useTranslation()
  const { isAdmin } = useAuth()
  const [searching, setSearching] = useState(false)
  const qc = useQueryClient()
  const [addingToPlaylist, setAddingToPlaylist] = useState(false)
  const [filmMatchOpen, setFilmMatchOpen] = useState(false)
  const [cachingLan, setCachingLan] = useState(false)

  const handleLanCache = async (targetSeason?: number) => {
    if (cachingLan) return
    setCachingLan(true)
    try {
      const res = await prefetchToLanCache({
        mediaType: media.kind === 'tv' ? 'series' : 'movie',
        tmdbId: media.id,
        ...(targetSeason !== undefined ? { seasonNumber: targetSeason } : {}),
      })
      void qc.invalidateQueries({ queryKey: queryKeys.lanCacheStatus })
      if (res.queued > 0) {
        toast.success(t('lanCachePrefetchQueued', { queued: res.queued, cached: res.skippedCached }))
      } else if (res.skippedCached > 0 && res.skippedActive === 0 && res.skippedTooLarge === 0 && res.skippedUnsupported === 0) {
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
      if (res.truncated) {
        toast.info(t('lanCachePrefetchTruncated'))
      }
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : t('requestFailed'))
    } finally {
      setCachingLan(false)
    }
  }
  const tmdbUrl = `https://www.themoviedb.org/${media.kind}/${media.id}`
  const imdbUrl = media.ids.imdb ? `https://www.imdb.com/title/${media.ids.imdb}/` : null

  return (
    <>
      {searching ? (
        <ReleaseSearchRunDialog
          context={getMediaReleaseSearchContext(media, seasonNumber)}
          onClose={() => setSearching(false)}
        />
      ) : null}
      {inLibrary ? (
        <AddToPlaylistDialog
          open={addingToPlaylist}
          onOpenChange={setAddingToPlaylist}
          title={{ kind: media.kind, tmdbId: media.id }}
          name={media.title}
        />
      ) : null}
      {filmMatches?.length ? (
        <FilmMatchDialog
          kind={media.kind}
          currentId={media.id}
          filmMatches={filmMatches}
          open={filmMatchOpen}
          onOpenChange={setFilmMatchOpen}
        />
      ) : null}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <ActionSibling label={t('more')}>
              <Ellipsis className="size-[22px]" strokeWidth={1.8} aria-hidden="true" />
            </ActionSibling>
          }
        />
        <DropdownMenuContent align="end" sideOffset={8} className="w-60 rounded-xl p-1.5">
          {children}
          {inLibrary ? (
            <DropdownMenuItem
              className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
              onClick={() => setAddingToPlaylist(true)}
            >
              <ListPlus strokeWidth={1.8} />
              {t('playlistAddTo')}
            </DropdownMenuItem>
          ) : null}
          {filmMatches?.length ? (
            <DropdownMenuItem
              className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
              onClick={() => setFilmMatchOpen(true)}
            >
              <Search strokeWidth={1.8} />
              {t(media.kind === 'tv' ? 'filmMatchWrongSeries' : 'filmMatchWrongMovie')}
            </DropdownMenuItem>
          ) : null}
          <DropdownMenuItem
            className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
            onClick={() => openExternal(tmdbUrl)}
          >
            <Globe strokeWidth={1.8} />
            {t('openOnTmdb')}
          </DropdownMenuItem>
          {imdbUrl ? (
            <DropdownMenuItem
              className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
              onClick={() => openExternal(imdbUrl)}
            >
              <Globe strokeWidth={1.8} />
              {t('openOnImdb')}
            </DropdownMenuItem>
          ) : null}
          {isAdmin ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel className="px-2.5 pt-2 text-[12px] text-ink-3">
                  {t('navGroupAdmin')}
                </DropdownMenuLabel>
                <DropdownMenuItem
                  className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                  onClick={() => setSearching(true)}
                >
                  <Search strokeWidth={1.8} />
                  {t('searchReleases')}
                </DropdownMenuItem>
                {inLibrary ? (
                  media.kind === 'tv' ? (
                    <>
                      {seasonNumber !== undefined ? (
                        <DropdownMenuItem
                          className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                          disabled={cachingLan}
                          onClick={() => void handleLanCache(seasonNumber)}
                        >
                          <HardDriveDownload strokeWidth={1.8} />
                          {t('lanCachePrefetchSeason', { season: seasonNumber })}
                        </DropdownMenuItem>
                      ) : null}
                      <DropdownMenuItem
                        className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                        disabled={cachingLan}
                        onClick={() => void handleLanCache(undefined)}
                      >
                        <HardDriveDownload strokeWidth={1.8} />
                        {t('lanCachePrefetchSeries')}
                      </DropdownMenuItem>
                    </>
                  ) : (
                    <DropdownMenuItem
                      className="gap-2.5 rounded-lg px-2.5 py-2 text-[14px]"
                      disabled={cachingLan}
                      onClick={() => void handleLanCache(undefined)}
                    >
                      <HardDriveDownload strokeWidth={1.8} />
                      {t('lanCachePrefetchAction')}
                    </DropdownMenuItem>
                  )
                ) : null}
              </DropdownMenuGroup>
            </>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}

function VersionChips({
  versions,
  selected,
  onSelect,
}: {
  versions: MediaVersion[]
  selected: MediaVersion
  onSelect: (versionId: string) => void
}) {
  const { t } = useTranslation()
  const chipClassName =
    'inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg bg-glass px-3 font-semibold text-[13px] text-ink tabular-nums backdrop-blur-xl'
  const label = [qualityLabel(selected.quality, selected.tech), formatBytes(selected.sizeBytes)]
    .filter(Boolean)
    .join(' · ')

  return (
    <div className="mt-4 flex gap-2 overflow-x-auto sm:flex-wrap">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <button
              type="button"
              aria-label={t('titleVersionsLabel')}
              className={cn(chipClassName, 'hover:bg-glass-hover')}
            >
              <Cloud className="size-3.5" strokeWidth={1.8} aria-hidden="true" />
              {label || t('titleUnknownQuality')}
              {versions.length > 1 ? (
                <em className="ml-0.5 text-ink-3 not-italic">· {t('titleVersionCount', { count: versions.length })}</em>
              ) : null}
              <ChevronDown className="size-3.5 text-ink-3" aria-hidden="true" />
            </button>
          }
        />
        <DropdownMenuContent
          align="start"
          sideOffset={8}
          className="w-[min(560px,calc(100vw-2rem))] rounded-[14px] p-1.5"
        >
          <DropdownMenuGroup>
            <DropdownMenuLabel className="px-3 pt-2.5 pb-1.5 font-semibold text-[12px] text-ink-3">
              {t('titleVersionsHeading', { count: versions.length, context: desktopContext() })}
            </DropdownMenuLabel>
            <DropdownMenuRadioGroup value={selected.id} onValueChange={(value) => onSelect(String(value))}>
              {versions.map((version) => (
                <VersionRow key={version.id} version={version} />
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuGroup>
          <p className="px-3 pt-2 pb-2.5 text-[12px] text-ink-3 leading-normal">
            {t('titleVersionsNote', { count: versions.length })}
          </p>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )
}

function VersionRow({ version }: { version: MediaVersion }) {
  const { t } = useTranslation()
  const web = canPlayInBrowser(version)
  const tech = techLabel(version.tech)
  return (
    <DropdownMenuRadioItem
      closeOnClick
      value={version.id}
      className="grid grid-cols-[1fr_auto] items-start gap-x-3 gap-y-1 rounded-[10px] py-3 pr-9 pl-3"
    >
      <b className="font-bold text-[15px]">
        {resolutionLabel(version.quality, version.tech) ?? t('titleUnknownQuality')}
        {sourceLabel(version.quality) ? (
          <span className="ml-1.5 font-medium text-ink-2">{sourceLabel(version.quality)}</span>
        ) : null}
      </b>
      <span
        className={cn(
          'rounded-md px-2 py-0.5 font-semibold text-[12px]',
          web ? 'bg-ready/12 text-ready' : 'bg-glass text-ink-2',
        )}
      >
        {web ? t('titleVersionBrowser', { context: desktopContext() }) : t('titleVersionExternal')}
      </span>
      <span className="truncate text-[13px] text-ink-2">{tech || version.fileName}</span>
      <span className="text-right text-[13px] text-ink-3 tabular-nums">{formatBytes(version.sizeBytes)}</span>
      <span className="col-span-2 mt-1 flex flex-wrap gap-1.5">
        {version.locations.map((location) => (
          <span
            key={location.fileId}
            className="inline-flex h-[22px] items-center gap-1.5 rounded-md bg-glass px-2 text-[12px] text-ink-2"
          >
            <Cloud className="size-3" strokeWidth={1.8} aria-hidden="true" />
            {location.storageName}
          </span>
        ))}
        {version.locations.length > 1 ? (
          <span className="inline-flex h-[22px] items-center rounded-md bg-glass px-2 text-[12px] text-ink-2">
            {t('titleVersionCopies', { count: version.locations.length })}
          </span>
        ) : null}
      </span>
    </DropdownMenuRadioItem>
  )
}

export function Credits({ media }: { media: MediaDetails }) {
  const { t } = useTranslation()
  const cast = media.cast.slice(0, 3).map((person) => person.name)
  if (!media.director && cast.length === 0) return null
  return (
    <p className="mt-3.5 text-[14px] text-ink-3 max-sm:hidden">
      {media.director ? (
        <>
          <b className="font-semibold text-ink-2">{t('director')}</b> {media.director}
        </>
      ) : null}
      {media.director && cast.length ? ' · ' : null}
      {cast.length ? (
        <>
          <b className="font-semibold text-ink-2">{t('starring')}</b> {cast.join(t('listSeparator'))}
        </>
      ) : null}
    </p>
  )
}

function TitleRows({ media }: { media: MediaDetails }) {
  const { t } = useTranslation()
  const collection = media.collection
  return (
    <>
      {collection ? (
        <Rail
          title={t('titleCollectionHeading', { name: collection.name, count: collection.parts.length })}
          action={
            <Link
              to={`/collections/tmdb/${collection.id}`}
              className="font-semibold text-[14px] text-ink-2 transition-colors hover:text-ink"
            >
              {t('collectionView')}
            </Link>
          }
        >
          {collection.parts.map((part, index) => (
            <Poster
              key={part.id}
              item={part}
              sub={[
                t('titleCollectionPart', { number: index + 1 }),
                part.releaseYear,
                part.id === media.id ? t('titleCollectionCurrent') : null,
              ]
                .filter(Boolean)
                .join(' · ')}
            />
          ))}
        </Rail>
      ) : null}
      {media.cast.length ? (
        <Rail title={t('cast')}>
          {media.cast.map((person) => (
            <Link
              key={`${person.id}-${person.role}`}
              to={`/people/${person.id}`}
              className="group/person w-[132px] flex-none snap-start"
            >
              <div className="h-[176px] w-[132px] overflow-hidden rounded-[10px] bg-ground-raise">
                {person.portraitUrl ? (
                  <img src={person.portraitUrl} alt="" loading="lazy" className="size-full object-cover" />
                ) : null}
              </div>
              <b className="mt-2.5 block truncate font-semibold text-[14px] text-ink">{person.name}</b>
              <span className="mt-0.5 block truncate text-[13px] text-ink-3">{person.role}</span>
            </Link>
          ))}
        </Rail>
      ) : null}
      {media.director && media.directorFilms.length ? (
        <Rail title={t('titleMoreFromDirector', { name: media.director })}>
          {media.directorFilms.map((film) => (
            <Poster key={film.id} item={film} />
          ))}
        </Rail>
      ) : null}
    </>
  )
}

export function StageSkeleton() {
  return (
    <section
      data-theme="dark"
      className="relative flex min-h-[80vh] items-end bg-ground px-4 pb-8 sm:min-h-[88vh] sm:px-[56px] sm:pb-[56px]"
    >
      <TopBar />
      <div className="grid w-full max-w-[620px] gap-5">
        <Skeleton className="h-24 w-72 bg-glass" />
        <Skeleton className="h-5 w-64 bg-glass" />
        <Skeleton className="h-[52px] w-44 rounded-xl bg-glass" />
        <Skeleton className="h-16 w-full bg-glass" />
      </div>
    </section>
  )
}
