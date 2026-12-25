import { bookAuthorIdFromKey } from '@shared/book-address'
import { musicRequestTarget, parseTmdbMediaKey } from '@shared/media-key'
import type { RequestKind } from '@shared/types/common'
import type { RequestQuotaProblem, RequestSummary } from '@shared/types/requests'
import dayjs from 'dayjs'
import 'dayjs/locale/zh-cn'
import relativeTime from 'dayjs/plugin/relativeTime'
import { authorPath, bookPath } from '@/features/books/book-format'
import { albumPath, artistPath, songPath } from '@/features/music/music-format'
import { ApiError } from '@/shared/api'
import { requestProgress } from '@/shared/lib/hooks/use-request-queries'

dayjs.extend(relativeTime)

type Translate = (key: string, options?: Record<string, unknown>) => string

export function requestHref(request: Pick<RequestSummary, 'kind' | 'mediaKey' | 'seasonNumber'>): string {
  if (request.kind === 'movie' || request.kind === 'tv') {
    const tmdbId = parseTmdbMediaKey(request.mediaKey)?.tmdbId
    if (request.kind === 'movie') return `/movies/${tmdbId}`
    return request.seasonNumber === null ? `/series/${tmdbId}` : `/series/${tmdbId}?s=${request.seasonNumber}`
  }
  const author = bookAuthorIdFromKey(request.mediaKey)
  if (author) return authorPath(author)
  if (request.kind === 'book') return bookPath(request.mediaKey)
  const target = musicRequestTarget(request.mediaKey)
  if (target === 'artist') return artistPath(request.mediaKey)
  if (target === 'song') return songPath(request.mediaKey) ?? '/music'
  return albumPath(request.mediaKey)
}

export function requestPlayHref(request: Pick<RequestSummary, 'kind' | 'mediaKey' | 'seasonNumber'>): string {
  if (request.kind === 'movie') return `/watch/movie/${parseTmdbMediaKey(request.mediaKey)?.tmdbId}`
  return requestHref(request)
}

export function requestScope(request: Pick<RequestSummary, 'seasonNumber' | 'kind'>, t: Translate): string | null {
  return request.kind === 'tv' && request.seasonNumber !== null
    ? t('requestSeasonNumber', { number: request.seasonNumber })
    : null
}

export function requestBookFormat(request: Pick<RequestSummary, 'bookFormat'>, t: Translate): string | null {
  return request.bookFormat === null ? null : t(request.bookFormat)
}

export function dateLocale(language: string): string {
  return language.toLowerCase().startsWith('zh') ? 'zh-cn' : 'en'
}

export function shortDay(value: string, language: string, t: Translate): string {
  const day = dayjs(value).locale(dateLocale(language))
  if (day.isSame(dayjs(), 'day')) return t('requestToday')
  return day.format(t('requestDayFormat'))
}

export function retryLabel(nextSearchAt: string | null, t: Translate): string | null {
  if (!nextSearchAt) return null
  return t('requestRetryAt', { time: dayjs(nextSearchAt).format('HH:mm') })
}

export function requestLine(request: RequestSummary, t: Translate, language: string): string {
  switch (request.stage) {
    case 'pending':
      return t('requestLinePending')
    case 'searching':
      return t('requestLineSearching')
    case 'waiting':
      if (request.fulfilmentMessage === 'not-released') return t('requestLineNotReleased')
      if (request.fulfilmentMessage === 'not-aired') return t('requestLineNotAired')
      return t('requestLineWaiting')
    case 'failed':
      return t('requestLineFailed')
    case 'downloading': {
      const progress = requestProgress(request)
      return progress === null ? t('requestLineArriving') : t('requestLineArrivingPercent', { percent: progress })
    }
    case 'filing':
      return t('requestLineFiling')
    case 'completed':
      return t('requestLineAdded', { day: shortDay(request.updatedAt, language, t) })
    case 'rejected': {
      const message = metadataFailureMessage(request.fulfilmentMessage, t)
      if (message) {
        return request.fulfilmentMessage === 'request-item-unknown' && request.rejectionReason
          ? `${message} ${request.rejectionReason}`
          : message
      }
      return request.rejectionReason
        ? t('requestLineRejectedReason', { reason: request.rejectionReason })
        : t('requestLineRejected')
    }
  }
}

export function fulfilmentReason(request: RequestSummary, t: Translate): string {
  if (request.download?.status === 'failed') return t('fulfilmentDownloadFailed')
  if (request.download?.status === 'canceled') return t('fulfilmentDownloadCanceled')
  return t(`fulfilment_${request.fulfilmentMessage ?? 'no-release'}`)
}

// [spec: requests/waits-for-downloader-shown]
export function needsDownloader(request: RequestSummary): boolean {
  return request.stage === 'failed' && request.fulfilmentMessage === 'downloader-not-set-up'
}

export function isAlert(request: RequestSummary): boolean {
  return request.stage === 'failed' || request.stage === 'rejected'
}

export function quotaRefusal(error: unknown, t: Translate, language: string): string | null {
  if (!(error instanceof ApiError) || error.problemType !== 'request-quota-exceeded') return null
  const { kind, limit, retryAt } = (error.problem ?? {}) as Partial<RequestQuotaProblem>
  return quotaUsedUp(kind ?? 'movie', limit ?? 0, retryAt ?? null, t, language)
}

export function isMetadataUnavailableError(error: unknown): boolean {
  return (
    error instanceof ApiError && (error.problemType === 'upstream-unavailable' || error.problemType === 'metadata-busy')
  )
}

export function requestFailureMessage(error: unknown, t: Translate, language: string): string {
  const quota = quotaRefusal(error, t, language)
  if (quota) return quota
  if (error instanceof ApiError && error.status === 409) return t('requestAlreadyOpen')
  return mediaFailureMessage(error, t) ?? t('requestSubmitFailed')
}

export function mediaFailureMessage(error: unknown, t: Translate): string | null {
  if (!(error instanceof Error)) return null
  if (isMetadataUnavailableError(error)) return t('requestMetadataUnavailable')
  return (error instanceof ApiError && metadataFailureMessage(error.problemType, t)) || error.message
}

function metadataFailureMessage(problem: string | null | undefined, t: Translate): string | null {
  if (problem === 'request-source-off') return t('requestSourceOff')
  if (problem === 'request-item-unknown') return t('requestItemUnknown')
  return null
}

export function quotaUsedUp(
  kind: RequestKind,
  limit: number,
  retryAt: string | null,
  t: Translate,
  language: string,
): string {
  const what = t(`requestQuotaKind_${kind}`)
  if (!retryAt || limit === 0) return t('requestQuotaNone', { what })
  const day = dayjs(retryAt).locale(dateLocale(language))
  return t('requestQuotaUsed', {
    what,
    limit,
    unit: t(`requestQuotaUnit_${kind}`),
    date: day.format(t('requestQuotaRetryFormat')),
  })
}
