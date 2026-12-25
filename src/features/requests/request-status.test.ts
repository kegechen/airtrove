import { describe, expect, it } from 'vitest'
import { ApiError } from '@/shared/api'
import { fulfilmentReason, isMetadataUnavailableError, quotaRefusal, requestFailureMessage } from './request-status'

const t = (key: string, options?: Record<string, unknown>) =>
  key === 'requestQuotaRetryFormat' ? 'MMM D, HH:mm' : `${key}${options ? JSON.stringify(options) : ''}`

function refusal(problem: Record<string, unknown>) {
  return new ApiError('quota', 429, {
    type: 'https://app.test/problems/request-quota-exceeded',
    ...problem,
  })
}

describe('quotaRefusal', () => {
  it('words a used-up weekly quota with when another request fits', () => {
    expect(quotaRefusal(refusal({ kind: 'movie', limit: 3, retryAt: '2026-12-05T08:30:00Z' }), t, 'en')).toMatch(
      /^requestQuotaUsed\{"what":"requestQuotaKind_movie","limit":3,"unit":"requestQuotaUnit_movie","date":"Dec 5, \d\d:30"\}$/,
    )
    expect(quotaRefusal(refusal({ kind: 'book', limit: 0, retryAt: null }), t, 'zh-CN')).toBe(
      'requestQuotaNone{"what":"requestQuotaKind_book"}',
    )
  })

  it('leaves other failures alone', () => {
    expect(quotaRefusal(new ApiError('open', 409), t, 'en')).toBeNull()
    expect(quotaRefusal(new Error('boom'), t, 'en')).toBeNull()
  })
})

describe('requestFailureMessage', () => {
  it('maps quota, conflict, metadata unavailability, and fallback errors', () => {
    expect(requestFailureMessage(refusal({ kind: 'book', limit: 0, retryAt: null }), t, 'en')).toBe(
      'requestQuotaNone{"what":"requestQuotaKind_book"}',
    )
    expect(requestFailureMessage(new ApiError('open', 409), t, 'en')).toBe('requestAlreadyOpen')
    expect(
      requestFailureMessage(
        new ApiError('unavailable', 502, { type: 'https://app.test/problems/upstream-unavailable' }),
        t,
        'en',
      ),
    ).toBe('requestMetadataUnavailable')
    expect(
      requestFailureMessage(new ApiError('busy', 503, { type: 'https://app.test/problems/metadata-busy' }), t, 'en'),
    ).toBe('requestMetadataUnavailable')
    expect(
      requestFailureMessage(
        new ApiError('off', 502, { type: 'https://app.test/problems/request-source-off' }),
        t,
        'en',
      ),
    ).toBe('requestSourceOff')
    expect(
      requestFailureMessage(
        new ApiError('unknown', 404, { type: 'https://app.test/problems/request-item-unknown' }),
        t,
        'en',
      ),
    ).toBe('requestItemUnknown')
    expect(requestFailureMessage(new ApiError('Server failed', 500), t, 'en')).toBe('Server failed')
    expect(requestFailureMessage(new Error('network'), t, 'en')).toBe('network')
    expect(requestFailureMessage('unknown', t, 'en')).toBe('requestSubmitFailed')
  })

  it('recognizes upstream-unavailable and metadata-busy only for ApiError', () => {
    expect(
      isMetadataUnavailableError(
        new ApiError('unavailable', 502, { type: 'https://app.test/problems/upstream-unavailable' }),
      ),
    ).toBe(true)
    expect(
      isMetadataUnavailableError(new ApiError('busy', 503, { type: 'https://app.test/problems/metadata-busy' })),
    ).toBe(true)
    expect(
      isMetadataUnavailableError(new ApiError('not found', 404, { type: 'https://app.test/problems/not-found' })),
    ).toBe(false)
    expect(isMetadataUnavailableError(new Error('upstream-unavailable'))).toBe(false)
  })
})

describe('fulfilmentReason', () => {
  it('distinguishes failed downloads, canceled downloads, and fulfilment messages', () => {
    expect(fulfilmentReason({ download: { status: 'failed' }, fulfilmentMessage: null } as never, t)).toBe(
      'fulfilmentDownloadFailed',
    )
    expect(fulfilmentReason({ download: { status: 'canceled' }, fulfilmentMessage: null } as never, t)).toBe(
      'fulfilmentDownloadCanceled',
    )
    expect(fulfilmentReason({ download: null, fulfilmentMessage: 'no-release' } as never, t)).toBe(
      'fulfilment_no-release',
    )
  })
})
