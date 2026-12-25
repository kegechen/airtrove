import type {
  StorageScanCandidateReason,
  StorageScanFile,
  StorageScanFileCandidate,
  StorageScanFileMatch,
} from '@shared/types/library'
import type { BookSearchItem, MediaSearchItem, MusicAlbumSearchItem } from '@shared/types/metadata'
import type { StorageScanFileMedia, StorageSummary } from '@shared/types/storage'
import { LoaderCircle } from 'lucide-react'
import { type FormEvent, useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Link, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { getTmdbLanguage } from '@/app/i18n'
import { AdminGlyph } from '@/features/admin/admin-glyphs'
import {
  AdminBar,
  AdminMain,
  adminButtonClass,
  adminButtonLightClass,
  formatSize,
  spokenDay,
} from '@/features/admin/admin-ui'
import { Segments } from '@/features/title/films-chrome'
import { useMediaSearch } from '@/shared/lib/hooks/use-media-queries'
import {
  useMatchScanFile,
  useScanFileCandidates,
  useScanMatchSearch,
  useSkipScanFile,
  useUnidentifiedFiles,
} from '@/shared/lib/hooks/use-storage-queries'
import { cn } from '@/shared/lib/utils'
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/shared/ui/empty'
import { LoadMore } from '@/shared/ui/load-more'
import { Skeleton } from '@/shared/ui/skeleton'

type Translate = (key: string, options?: Record<string, unknown>) => string
type MatchKind = 'movie' | 'tv'

interface Choice {
  media: MediaSearchItem
  reason: string | null
}

export function StorageMatchWorkspace({ storages }: { storages: StorageSummary[] }) {
  const { t, i18n } = useTranslation()
  const [searchParams, setSearchParams] = useSearchParams()
  const storageId = searchParams.get('storage') ?? undefined
  const files = useUnidentifiedFiles(storageId)
  const items = files.data?.pages.flatMap((page) => page.items) ?? []
  const total = files.data?.pages[0]?.pagination.totalItems ?? 0
  const fileId = searchParams.get('file')
  const selected = items.find((file) => file.id === fileId) ?? items[0] ?? null
  const storageName = storageId ? (storages.find((storage) => storage.id === storageId)?.name ?? null) : null
  const latest = items.reduce((value, file) => (file.scannedAt > value ? file.scannedAt : value), '')

  const selectedFolder = selected ? folderOf(selected.path) : '/'
  const sameFolderCount =
    selected && selectedFolder !== '/'
      ? items.filter(
          (item) =>
            item.storageId === selected.storageId &&
            (item.collectionType === 'tvshows' || item.collectionType === 'movies') &&
            folderOf(item.path) === selectedFolder,
        ).length
      : 0

  function selectFile(id: string | null) {
    setSearchParams(
      (params) => {
        const next = new URLSearchParams(params)
        if (id === null) next.delete('file')
        else next.set('file', id)
        return next
      },
      { replace: true, state: { keepScroll: true } },
    )
  }

  function selectAfter(file: StorageScanFile, matchedFolder = false) {
    const index = items.findIndex((item) => item.id === file.id)
    if (matchedFolder) {
      const folder = folderOf(file.path)
      const outsideFolder = (item: StorageScanFile) =>
        item.id !== file.id &&
        !(
          item.storageId === file.storageId &&
          (item.collectionType === 'tvshows' || item.collectionType === 'movies') &&
          folderOf(item.path) === folder
        )
      const after = index >= 0 ? items.slice(index + 1).find(outsideFolder) : undefined
      const before = index > 0 ? [...items.slice(0, index)].reverse().find(outsideFolder) : undefined
      const next = after ?? before ?? null
      if (next) selectFile(next.id)
      return
    }
    const next = items[index + 1] ?? items[index - 1] ?? null
    selectFile(next?.id ?? null)
  }

  return (
    <>
      <AdminBar title={t('matchPageTitle')} />
      <AdminMain>
        <div className="mb-[18px] flex flex-wrap items-center gap-3">
          <Link to="/admin/storages" className={adminButtonClass}>
            <AdminGlyph name="back" />
            {t('storages')}
          </Link>
          {files.isSuccess ? (
            <span className="text-[14px] text-ink-2">
              {[
                storageName ?? t('matchAllStorages'),
                latest ? t('matchScanDay', { day: spokenDay(latest, t, i18n.language) }) : null,
                t('matchFileCount', { count: total }),
              ]
                .filter(Boolean)
                .join(' · ')}
            </span>
          ) : null}
        </div>
        {files.isLoading ? <Skeleton className="h-[560px] rounded-2xl" /> : null}
        {files.error ? (
          <p role="alert" className="text-danger text-sm">
            {files.error instanceof Error ? files.error.message : t('matchLoadFailed')}
          </p>
        ) : null}
        {files.isSuccess && items.length === 0 ? (
          <Empty className="min-h-[280px] rounded-2xl border border-line">
            <EmptyHeader>
              <EmptyTitle>{t('matchEmptyTitle')}</EmptyTitle>
              <EmptyDescription>{t('matchEmptyDescription')}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : null}
        {selected ? (
          <div className="grid min-h-[560px] overflow-hidden rounded-2xl border border-line bg-ground-raise lg:grid-cols-[380px_minmax(0,1fr)]">
            <ul
              aria-label={t('matchFiles')}
              className="max-h-[320px] overflow-y-auto border-line border-b lg:max-h-[720px] lg:border-r lg:border-b-0"
            >
              {items.map((file) => (
                <li key={file.id}>
                  <button
                    type="button"
                    aria-current={file.id === selected.id ? 'true' : undefined}
                    onClick={() => selectFile(file.id)}
                    className={cn(
                      'block w-full border-line border-b px-[18px] py-3.5 text-left hover:bg-glass',
                      file.id === selected.id && 'bg-glass-hover hover:bg-glass-hover',
                    )}
                  >
                    <code className="block truncate font-medium font-mono text-[13px] text-ink">{file.name}</code>
                    <small className="mt-[5px] flex gap-2 text-[12px] text-ink-3">
                      <span className="shrink-0 tabular-nums">{formatSize(file.sizeBytes)}</span>
                      <span className="truncate">{folderOf(file.path)}</span>
                      {file.guessed ? <span className="shrink-0 text-ready">{t('matchHasGuess')}</span> : null}
                    </small>
                  </button>
                </li>
              ))}
              {files.hasNextPage ? (
                <li className="p-3">
                  <LoadMore list={files} className="mt-6 mb-10" />
                </li>
              ) : null}
            </ul>
            <MatchPanel
              key={selected.id}
              file={selected}
              sameFolderCount={sameFolderCount}
              hasMore={files.hasNextPage}
              onResolved={(matchedFolder) => selectAfter(selected, matchedFolder)}
            />
          </div>
        ) : null}
      </AdminMain>
    </>
  )
}

function MatchPanel({
  file,
  sameFolderCount,
  hasMore,
  onResolved,
}: {
  file: StorageScanFile
  sameFolderCount: number
  hasMore: boolean
  onResolved: (matchedFolder?: boolean) => void
}) {
  if (file.collectionType === 'music')
    return <CatalogMatchPanel kind="album" file={file} onResolved={() => onResolved(false)} />
  if (file.collectionType === 'books')
    return <CatalogMatchPanel kind="book" file={file} onResolved={() => onResolved(false)} />
  return <VideoMatchPanel file={file} sameFolderCount={sameFolderCount} hasMore={hasMore} onResolved={onResolved} />
}

function VideoMatchPanel({
  file,
  sameFolderCount,
  hasMore,
  onResolved,
}: {
  file: StorageScanFile
  sameFolderCount: number
  hasMore: boolean
  onResolved: (matchedFolder?: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const candidates = useScanFileCandidates(file.id)
  const videoCandidates = useMemo(
    () => (candidates.data ?? []).flatMap((candidate) => (candidate.kind === 'video' ? [candidate] : [])),
    [candidates.data],
  )
  const best = videoCandidates.find((candidate) => candidate.best)
  const [kind, setKind] = useState<MatchKind>(file.collectionType === 'tvshows' ? 'tv' : 'movie')
  const [query, setQuery] = useState<string | null>(null)
  const [searched, setSearched] = useState<string | null>(null)
  const [chosen, setChosen] = useState<MediaSearchItem | null>(null)
  const [season, setSeason] = useState(String(file.guess.seasonNumber ?? 1))
  const [episode, setEpisode] = useState(String(file.guess.episodeNumber ?? 1))
  const [pendingAction, setPendingAction] = useState<'skip' | 'match' | 'match-folder' | null>(null)
  const search = useMediaSearch(searched ?? '', getTmdbLanguage(i18n.language), { enabled: searched !== null })
  const match = useMatchScanFile()
  const skip = useSkipScanFile()

  useEffect(() => {
    if (!best) return
    setChosen((current) => current ?? best.media)
    setKind(best.media.kind === 'tv' ? 'tv' : 'movie')
  }, [best])
  const searchValue = query ?? (candidates.isSuccess ? (best?.media.title ?? file.guess.title) : '')

  const choices: Choice[] = useMemo(() => {
    const all: Choice[] =
      searched === null
        ? videoCandidates.map((candidate) => ({
            media: candidate.media,
            reason: candidateReason(candidate, file, t),
          }))
        : (search.data ?? []).map((media) => ({ media, reason: null }))
    return all.filter((choice) => choice.media.kind === kind)
  }, [videoCandidates, search.data, searched, kind, file, t])
  const loading = searched === null ? candidates.isLoading : search.isLoading

  const seasonNumber = Number(season)
  const episodeNumber = Number(episode)
  const episodeValid =
    Number.isInteger(seasonNumber) && seasonNumber >= 0 && Number.isInteger(episodeNumber) && episodeNumber >= 1
  const target: StorageScanFileMatch | null =
    chosen && chosen.kind === kind
      ? kind === 'movie'
        ? { kind: 'movie', tmdbId: chosen.id }
        : episodeValid
          ? { kind: 'tv', tmdbId: chosen.id, seasonNumber, episodeNumber }
          : null
      : null
  const canMatchFolder = kind === 'tv' && folderOf(file.path) !== '/' && (sameFolderCount > 1 || hasMore)
  const folderCountLabel = sameFolderCount > 1 ? (hasMore ? `${sameFolderCount}+` : String(sameFolderCount)) : null
  const busy = match.isPending || skip.isPending || match.isSuccess || skip.isSuccess

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const value = searchValue.trim()
    setSearched(value ? value : null)
  }

  function resolve(action: 'match' | 'match-folder' | 'skip') {
    setPendingAction(action)
    if (action === 'skip') {
      skip.mutate(file.id, {
        onSuccess: () => {
          toast.success(t('matchSkipped'))
          onResolved(false)
        },
        onError: (error: Error) => {
          setPendingAction(null)
          toast.error(error.message || t('matchFailed'))
        },
      })
      return
    }
    if (!target) {
      setPendingAction(null)
      return
    }
    const payload = action === 'match-folder' && target.kind === 'tv' ? { ...target, matchFolder: true } : target
    match.mutate(
      { fileId: file.id, match: payload },
      {
        onSuccess: (result) => {
          const matchedCount = result.matchedCount ?? 1
          toast.success(
            action === 'match-folder' && matchedCount > 1
              ? t('matchDoneFolder', { title: chosen?.title ?? '', count: matchedCount })
              : t('matchDone', { title: chosen?.title ?? '' }),
          )
          onResolved(action === 'match-folder')
        },
        onError: (error: Error) => {
          setPendingAction(null)
          toast.error(error.message || t('matchFailed'))
        },
      },
    )
  }

  const facts = [formatSize(file.sizeBytes), ...mediaFacts(file.media, t)]

  return (
    <section aria-label={file.name} className="flex min-w-0 flex-col gap-[18px] px-4 py-5 sm:px-7 sm:py-6">
      <div className="rounded-xl bg-ground/60 px-4 py-3.5 text-[13px] text-ink-2 leading-[1.8]">
        <code className="break-all font-medium font-mono text-ink">{`/${file.path.replace(/^\/+/u, '')}`}</code>
        <br />
        <span className="tabular-nums">{facts.join(' · ')}</span>
      </div>
      <form onSubmit={submitSearch} className="flex flex-wrap items-center gap-2">
        <Segments
          label={t('matchKind')}
          value={kind}
          options={[
            { value: 'movie', label: t('matchKind_movie') },
            { value: 'tv', label: t('matchKind_tv') },
          ]}
          onChange={(value: MatchKind) => setKind(value)}
        />
        <input
          value={searchValue}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t('matchSearchPlaceholder')}
          aria-label={t('matchSearchPlaceholder')}
          enterKeyHint="search"
          className="h-9 min-w-[200px] flex-1 rounded-[9px] border border-line bg-ground/50 px-3 font-medium text-base mouse:text-[14px] text-ink outline-none placeholder:text-ink-3 focus-visible:border-ink/35"
        />
      </form>
      {kind === 'tv' ? (
        <div className="flex flex-wrap items-center gap-3 text-[13px] text-ink-2">
          <label className="flex items-center gap-2">
            {t('matchSeason')}
            <input
              type="number"
              min={0}
              value={season}
              onChange={(event) => setSeason(event.target.value)}
              className="h-[34px] w-20 rounded-[9px] border border-line bg-ground/50 px-2.5 text-ink tabular-nums outline-none"
            />
          </label>
          <label className="flex items-center gap-2">
            {t('matchEpisode')}
            <input
              type="number"
              min={1}
              value={episode}
              onChange={(event) => setEpisode(event.target.value)}
              className="h-[34px] w-20 rounded-[9px] border border-line bg-ground/50 px-2.5 text-ink tabular-nums outline-none"
            />
          </label>
        </div>
      ) : null}
      {searched !== null && search.error ? (
        <p role="alert" className="py-10 text-center text-danger text-[14px]">
          {search.error instanceof Error && search.error.message ? search.error.message : t('matchSearchFailed')}
        </p>
      ) : loading ? (
        <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className="aspect-[2/3] rounded-xl" />
          ))}
        </div>
      ) : choices.length === 0 ? (
        <p className="py-10 text-center text-[14px] text-ink-3">
          {searched === null ? t('matchNoGuesses') : t('matchNoResults')}
        </p>
      ) : (
        <div>
          <h3 className="mb-2.5 text-[13px] text-ink-3">
            {searched === null ? t('matchGuesses') : t('matchSearchResults', { query: searched })}
          </h3>
          <ul className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
            {choices.map((choice) => {
              const on = chosen?.id === choice.media.id && chosen.kind === choice.media.kind
              return (
                <li key={`${choice.media.kind}:${choice.media.id}`}>
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => setChosen(choice.media)}
                    className={cn(
                      'block w-full rounded-xl border border-line p-2.5 text-left hover:border-ink/30',
                      on && 'border-brand bg-brand/6 hover:border-brand',
                    )}
                  >
                    <span className="block aspect-[2/3] overflow-hidden rounded-[7px] bg-glass">
                      {choice.media.posterUrl ? (
                        <img src={choice.media.posterUrl} alt="" className="size-full object-cover" />
                      ) : null}
                    </span>
                    <b className="mt-2 block truncate font-semibold text-[14px] text-ink">{choice.media.title}</b>
                    <small className="mt-0.5 block text-[12px] text-ink-3">
                      {t(`matchKind_${choice.media.kind === 'tv' ? 'tv' : 'movie'}`)}
                      {choice.media.releaseYear ? ` · ${choice.media.releaseYear}` : ''}
                    </small>
                    {choice.reason ? (
                      <span className="mt-1.5 block text-[12px] text-ready">{choice.reason}</span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <div className="mt-auto flex flex-wrap gap-2.5 border-line border-t pt-2">
        <button type="button" className={adminButtonClass} disabled={busy} onClick={() => resolve('skip')}>
          {skip.isPending && pendingAction === 'skip' ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : null}
          {t('matchSkip')}
        </button>
        <span className="flex-1" />
        {canMatchFolder ? (
          <button
            type="button"
            className={sameFolderCount > 1 ? adminButtonLightClass : adminButtonClass}
            disabled={!target || busy}
            onClick={() => resolve('match-folder')}
          >
            {match.isPending && pendingAction === 'match-folder' ? (
              <LoaderCircle className="animate-spin" aria-hidden="true" />
            ) : null}
            {folderCountLabel ? t('matchSubmitFolderCount', { count: folderCountLabel }) : t('matchSubmitFolder')}
          </button>
        ) : null}
        <button
          type="button"
          className={canMatchFolder && sameFolderCount > 1 ? adminButtonClass : adminButtonLightClass}
          disabled={!target || busy}
          onClick={() => resolve('match')}
        >
          {match.isPending && pendingAction === 'match' ? (
            <LoaderCircle className="animate-spin" aria-hidden="true" />
          ) : null}
          {t('matchSubmit')}
        </button>
      </div>
    </section>
  )
}

const AUDIOBOOK_PART = /\.(?:m4b|m4a|mp3|aac|ogg|oga|opus|flac|wav)$/iu

interface CatalogChoice {
  mediaKey: string
  title: string
  byline: string
  year: string | null
  imageUrl: string | null
  reason: string | null
}

function albumChoice(album: MusicAlbumSearchItem, reason: string | null): CatalogChoice {
  return {
    mediaKey: album.mediaKey,
    title: album.title,
    byline: album.artist ?? '',
    year: album.releaseYear,
    imageUrl: album.coverArt.frontThumbnailUrl ?? album.coverArt.frontUrl,
    reason,
  }
}

function bookChoice(book: BookSearchItem, reason: string | null): CatalogChoice {
  return {
    mediaKey: book.mediaKey,
    title: book.title,
    byline: book.authors.join(', '),
    year: book.firstPublishYear === null ? null : String(book.firstPublishYear),
    imageUrl: book.coverUrl,
    reason,
  }
}

function CatalogMatchPanel({
  kind,
  file,
  onResolved,
}: {
  kind: 'album' | 'book'
  file: StorageScanFile
  onResolved: () => void
}) {
  const { t } = useTranslation()
  const candidates = useScanFileCandidates(file.id)
  const [query, setQuery] = useState<string | null>(null)
  const [searched, setSearched] = useState<string | null>(null)
  const [chosen, setChosen] = useState<CatalogChoice | null>(null)
  const search = useScanMatchSearch(kind, searched)
  const match = useMatchScanFile()
  const skip = useSkipScanFile()

  const guesses: CatalogChoice[] = useMemo(
    () =>
      (candidates.data ?? []).flatMap((candidate) => {
        const reason = catalogReason(candidate.reason, kind, t)
        if (candidate.kind === 'album') return [albumChoice(candidate.album, reason)]
        if (candidate.kind === 'book') return [bookChoice(candidate.book, reason)]
        return []
      }),
    [candidates.data, kind, t],
  )
  const best = candidates.data?.find((candidate) => candidate.best) ? guesses[0] : undefined
  useEffect(() => {
    if (best) setChosen((current) => current ?? best)
  }, [best])

  const choices: CatalogChoice[] =
    searched === null
      ? guesses
      : (search.data ?? []).map((item) =>
          kind === 'album' ? albumChoice(item as MusicAlbumSearchItem, null) : bookChoice(item as BookSearchItem, null),
        )
  const loading = searched === null ? candidates.isLoading : search.isLoading
  const guessText = [file.guess.title, file.guess.creator].filter(Boolean).join(' ')
  const searchValue = query ?? guessText
  const busy = match.isPending || skip.isPending || match.isSuccess || skip.isSuccess
  const square = kind === 'album'

  function submitSearch(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const value = searchValue.trim()
    setSearched(value ? value : null)
  }

  function resolve(action: 'match' | 'skip') {
    const done = {
      onSuccess: () => {
        toast.success(action === 'match' ? t(`matchDone_${kind}`, { title: chosen?.title ?? '' }) : t('matchSkipped'))
        onResolved()
      },
      onError: (error: Error) => toast.error(error.message || t('matchFailed')),
    }
    if (action === 'skip') skip.mutate(file.id, done)
    else if (chosen) match.mutate({ fileId: file.id, match: { kind, mediaKey: chosen.mediaKey } }, done)
  }

  return (
    <section aria-label={file.name} className="flex min-w-0 flex-col gap-[18px] px-4 py-5 sm:px-7 sm:py-6">
      <div className="rounded-xl bg-ground/60 px-4 py-3.5 text-[13px] text-ink-2 leading-[1.8]">
        <code className="break-all font-medium font-mono text-ink">{`/${file.path.replace(/^\/+/u, '')}`}</code>
        <br />
        <span className="tabular-nums">{formatSize(file.sizeBytes)}</span>
      </div>
      <form onSubmit={submitSearch} className="flex flex-wrap items-center gap-2">
        <input
          value={searchValue}
          onChange={(event) => setQuery(event.target.value)}
          placeholder={t(`matchSearchPlaceholder_${kind}`)}
          aria-label={t(`matchSearchPlaceholder_${kind}`)}
          enterKeyHint="search"
          className="h-9 min-w-[200px] flex-1 rounded-[9px] border border-line bg-ground/50 px-3 font-medium text-base mouse:text-[14px] text-ink outline-none placeholder:text-ink-3 focus-visible:border-ink/35"
        />
      </form>
      {kind === 'album' || AUDIOBOOK_PART.test(file.name) ? (
        <p className="text-[13px] text-ink-3">{t(`matchFolderHint_${kind === 'album' ? 'album' : 'audiobook'}`)}</p>
      ) : null}
      {searched !== null && search.error ? (
        <p role="alert" className="py-10 text-center text-danger text-[14px]">
          {search.error instanceof Error && search.error.message ? search.error.message : t('matchSearchFailed')}
        </p>
      ) : loading ? (
        <div className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
          {[0, 1, 2, 3].map((index) => (
            <Skeleton key={index} className={cn('rounded-xl', square ? 'aspect-square' : 'aspect-[2/3]')} />
          ))}
        </div>
      ) : choices.length === 0 ? (
        <p className="py-10 text-center text-[14px] text-ink-3">
          {searched === null ? t(`matchNoGuesses_${kind}`) : t('matchNoResults')}
        </p>
      ) : (
        <div>
          <h3 className="mb-2.5 text-[13px] text-ink-3">
            {searched === null ? t('matchGuesses') : t('matchSearchResults', { query: searched })}
          </h3>
          <ul className="grid grid-cols-2 gap-3.5 sm:grid-cols-4">
            {choices.map((choice) => {
              const on = chosen?.mediaKey === choice.mediaKey
              return (
                <li key={choice.mediaKey}>
                  <button
                    type="button"
                    aria-pressed={on}
                    onClick={() => setChosen(choice)}
                    className={cn(
                      'block w-full rounded-xl border border-line p-2.5 text-left hover:border-ink/30',
                      on && 'border-brand bg-brand/6 hover:border-brand',
                    )}
                  >
                    <span
                      className={cn(
                        'block overflow-hidden rounded-[7px] bg-glass',
                        square ? 'aspect-square' : 'aspect-[2/3]',
                      )}
                    >
                      {choice.imageUrl ? (
                        <img
                          src={choice.imageUrl}
                          alt=""
                          className="size-full object-cover"
                          onError={(event) => {
                            event.currentTarget.hidden = true
                          }}
                        />
                      ) : null}
                    </span>
                    <b className="mt-2 block truncate font-semibold text-[14px] text-ink">{choice.title}</b>
                    <small className="mt-0.5 block truncate text-[12px] text-ink-3">
                      {[choice.byline, choice.year].filter(Boolean).join(' · ')}
                    </small>
                    {choice.reason ? (
                      <span className="mt-1.5 block text-[12px] text-ready">{choice.reason}</span>
                    ) : null}
                  </button>
                </li>
              )
            })}
          </ul>
        </div>
      )}
      <div className="mt-auto flex flex-wrap gap-2.5 border-line border-t pt-2">
        <button type="button" className={adminButtonClass} disabled={busy} onClick={() => resolve('skip')}>
          {skip.isPending ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
          {t('matchSkip')}
        </button>
        <span className="flex-1" />
        <button
          type="button"
          className={adminButtonLightClass}
          disabled={!chosen || busy}
          onClick={() => resolve('match')}
        >
          {match.isPending ? <LoaderCircle className="animate-spin" aria-hidden="true" /> : null}
          {t('matchSubmit')}
        </button>
      </div>
    </section>
  )
}

function catalogReason(reason: StorageScanCandidateReason, kind: 'album' | 'book', t: Translate): string {
  if (reason === 'isbn') return t('matchReason_isbn')
  if (reason === 'title_and_creator') return t(`matchReason_title_and_creator_${kind}`)
  if (reason === 'title_and_year' || reason === 'title') return t(`matchReason_${reason}_${kind}`)
  return t('matchReason_search')
}

function candidateReason(
  candidate: Extract<StorageScanFileCandidate, { kind: 'video' }>,
  file: StorageScanFile,
  t: Translate,
): string {
  const kind = candidate.media.kind === 'tv' ? 'tv' : 'movie'
  const folder = parentFolder(file.path)
  if (
    (candidate.reason === 'title' || candidate.reason === 'title_and_year') &&
    file.collectionType === 'tvshows' &&
    folder &&
    sameTitle(folder, file.guess.title)
  ) {
    return t('matchReason_folder', { folder })
  }
  if (candidate.reason === 'year') return t(`matchReason_year_${kind}`)
  return t(`matchReason_${candidate.reason}`)
}

export function mediaFacts(media: StorageScanFileMedia | null, t: Translate): string[] {
  if (!media) return []
  const facts: string[] = []
  if (media.width && media.height) facts.push(`${media.width}×${media.height}`)
  if (media.videoCodec) facts.push(media.videoCodec)
  const channels = media.audioChannels ? (CHANNEL_LAYOUTS[media.audioChannels] ?? `${media.audioChannels}ch`) : null
  const audio = [media.audioCodec, channels].filter(Boolean).join(' ')
  if (audio) facts.push(audio)
  if (media.durationSeconds) facts.push(formatDuration(media.durationSeconds, t))
  return facts
}

const CHANNEL_LAYOUTS: Record<number, string> = { 1: '1.0', 2: '2.0', 6: '5.1', 8: '7.1' }

function formatDuration(seconds: number, t: Translate): string {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.round((seconds % 3600) / 60)
  return hours > 0 ? t('matchDurationHours', { hours, minutes }) : t('matchDurationMinutes', { minutes })
}

function folderOf(path: string): string {
  const trimmed = path.replace(/^\/+/u, '')
  const index = trimmed.lastIndexOf('/')
  return index > 0 ? `/${trimmed.slice(0, index)}` : '/'
}

function parentFolder(path: string): string | null {
  const parts = path.split('/').filter(Boolean)
  return parts.length > 1 ? (parts[parts.length - 2] ?? null) : null
}

function sameTitle(a: string, b: string): boolean {
  const normal = (value: string) =>
    value
      .normalize('NFKC')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim()
  return normal(a).includes(normal(b)) && normal(b).length > 0
}
