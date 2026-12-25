import { generateUuidV7 } from '@server/kernel/domain/uuidv7'
import {
  MetadataBusyError,
  MetadataPendingError,
  ResourceNotFoundError,
  UpstreamNotFoundError,
} from '@server/kernel/errors'
import type { CatalogKey } from '@server/modules/library'
import { BookProviderError, MusicProviderError } from '@server/modules/metadata'
import { defineEvent } from '@server/modules/platform'
import { saveLibraryState } from '@server/modules/shelf'
import { bookAuthorIdFromKey } from '@shared/book-address'
import { getMediaKeyLibraryKind, musicRequestTarget } from '@shared/media-key'
import { releaseCoversSeason } from '@shared/release-season'
import { REQUEST_KINDS, type RequestKind } from '@shared/types/common'
import {
  isRequestMetadataProblem,
  type OwnRequestPolicy,
  type RequestCounts,
  type RequestListGroup,
  type RequestStage,
  type RequestStatus,
} from '@shared/types/requests'
import { metadataProblem } from '../domain/metadata-problem'
import { QUOTA_WINDOW_MS, quotaVerdict } from '../domain/request-quota'
import {
  RequestAlreadyOpenError,
  RequestForbiddenError,
  RequestItemInvalidError,
  RequestQuotaExceededError,
  RequestSeasonMismatchError,
  RequestStateConflictError,
} from '../errors'
import { bookFormatOf, requestKindOf, workKeyOf } from '../items'
import type { RequestActor, RequestAsked, RequestRecord, RequestTransition } from '../ports'
import type { Deps } from './deps'
import { type RequestTarget, requestedItem } from './kinds'
import { notifyRequest } from './notifications'

export type { RequestActor } from '../ports'
export {
  RequestAlreadyOpenError,
  RequestForbiddenError,
  RequestItemInvalidError,
  RequestQuotaExceededError,
  RequestSeasonMismatchError,
  RequestStateConflictError,
}

export interface CreateRequestInput extends RequestTarget {
  subscriptionId?: string
}

export function requestKind(mediaKey: string): RequestKind {
  if (bookAuthorIdFromKey(mediaKey)) throw new RequestItemInvalidError('An author is followed, not requested.')
  const target = musicRequestTarget(mediaKey)
  if (target === 'artist') throw new RequestItemInvalidError('An artist is followed, not requested.')
  const kind = target ? 'music' : getMediaKeyLibraryKind(mediaKey)
  if (!kind) throw new RequestItemInvalidError('This item cannot be requested.')
  return kind
}

const ALREADY_REQUESTED = 'This item has already been requested.'

export async function createRequest(
  deps: Deps,
  actor: RequestActor,
  input: CreateRequestInput,
  now = Date.now(),
  options: { marks?: boolean } = {},
): Promise<RequestRecord> {
  if (!input.sourceTrackId) requestKind(input.mediaKey)
  const named = requestedItem(deps.mediaKinds.request, input)
  if (!named) throw new RequestItemInvalidError('This item cannot be requested.')
  const kind = requestKindOf(named.key.type)
  if (!kind) throw new RequestItemInvalidError('This item cannot be requested.')
  const policy = actor.isAdmin ? null : await deps.userSettings.get(actor.userId, 'request_policy')
  if (policy) await assertWithinQuota(deps, actor.userId, kind, policy.weeklyQuotas[kind], now)
  await refuseOpenRequest(deps, input.mediaKey, named.key)
  const asked = askedOf(input.mediaKey, named.key, options.marks === true)
  const created = await deps.requestsRepo.create({
    id: generateUuidV7(),
    requestedByUserId: actor.userId,
    asked,
    createdAt: now,
    status: actor.isAdmin || policy?.autoApprove ? 'approved' : 'pending',
    subscriptionId: input.subscriptionId ?? null,
    ...(input.sourceTrackId ? { sourceTrackId: input.sourceTrackId } : {}),
  })
  if (!created) {
    const open = await deps.requestsRepo.findOpenAsked(asked.workKey)
    throw new RequestAlreadyOpenError(ALREADY_REQUESTED, open?.id ?? null)
  }
  await enqueueRequest(deps, { requestId: created.id, directSong: Boolean(input.sourceTrackId) })
  return created
}

async function refuseOpenRequest(deps: Deps, mediaKey: string, key: CatalogKey): Promise<void> {
  const held = await deps.libraryCatalog.find(key)
  const equivalent =
    musicRequestTarget(mediaKey) === 'song'
      ? ((await deps.libraryCatalog.itemIdsOf([mediaKey])).get(mediaKey) ?? [])
      : []
  for (const itemId of new Set([...(held ? [held] : []), ...equivalent])) {
    const open = await deps.requestsRepo.findOpen(itemId)
    if (open) throw new RequestAlreadyOpenError(ALREADY_REQUESTED, open.id)
  }
}

function askedOf(mediaKey: string, key: CatalogKey, markOnDescribe: boolean): RequestAsked {
  return {
    workKey: workKeyOf(key),
    mediaKey,
    seasonNumber: key.type === 'Season' ? key.seasonNumber : null,
    bookFormat: bookFormatOf(key.type),
    markOnDescribe,
  }
}

export async function enqueueRequest(
  deps: Deps,
  { requestId, directSong }: { requestId: string; directSong: boolean },
  delaySeconds?: number,
) {
  if (!deps.requestFulfilmentQueue) return
  try {
    const message = { requestId, ...(directSong ? { directSong: true as const } : {}) }
    await (delaySeconds === undefined
      ? deps.requestFulfilmentQueue.enqueue(message)
      : deps.requestFulfilmentQueue.enqueue(message, delaySeconds))
  } catch (error) {
    console.error(
      JSON.stringify({
        event: 'request.fulfilment.enqueue_failed',
        requestId,
        errorClass: error instanceof Error ? error.name : 'UnknownError',
      }),
    )
  }
}

const DESCRIBE_RETRY_MS = 30 * 60 * 1000

export async function describeRequest(
  deps: Deps,
  request: RequestRecord,
  now = Date.now(),
): Promise<RequestRecord | null> {
  const { asked } = request
  if (!asked) return request
  const target: RequestTarget = {
    mediaKey: asked.mediaKey,
    ...(asked.seasonNumber !== null ? { seasonNumber: asked.seasonNumber } : {}),
    ...(asked.bookFormat === 'audiobook' ? { bookFormat: asked.bookFormat } : {}),
    ...(request.sourceTrackId ? { sourceTrackId: request.sourceTrackId } : {}),
  }
  const named = requestedItem(deps.mediaKinds.request, target)
  let itemId: string
  try {
    if (!named) throw new RequestItemInvalidError('This item cannot be requested.')
    itemId = await named.kind.describeRequested(deps, target)
  } catch (error) {
    const refusal = refusalOf(error)
    if (refusal) {
      const rejected = await deps.requestsRepo.transition(
        request.id,
        request.status,
        { ...refusal, status: 'rejected', nextSearchAt: null },
        now,
        { onlyUndescribed: true },
      )
      if (rejected) await notifyRequest(deps, 'request-rejected', rejected)
      return null
    }
    const busy = error instanceof MetadataBusyError || error instanceof MetadataPendingError
    const retryMs = busy ? error.retryAfterSeconds * 1000 : DESCRIBE_RETRY_MS
    console.warn(
      JSON.stringify({
        event: 'request.describe.deferred',
        requestId: request.id,
        errorClass: error instanceof Error ? error.name : 'UnknownError',
        message: error instanceof Error ? error.message : String(error),
      }),
    )
    await deps.requestsRepo.setFulfilment(
      request.id,
      {
        fulfilment: request.fulfilment,
        fulfilmentMessage: request.fulfilmentMessage,
        lastSearchedAt: request.lastSearchedAt,
        nextSearchAt: now + retryMs,
      },
      now,
      request.updatedAt,
    )
    if (busy) {
      await enqueueRequest(
        deps,
        { requestId: request.id, directSong: Boolean(request.sourceTrackId) },
        error.retryAfterSeconds,
      )
    }
    return null
  }
  const described = await deps.requestsRepo.describe(
    request.id,
    itemId,
    now,
    request.status === 'approved' ? now : null,
  )
  if (described === 'already-open') {
    const patch = { status: 'rejected' as const, rejectionReason: ALREADY_REQUESTED, itemId }
    const rejected = await deps.requestsRepo.transition(request.id, request.status, patch, now, {
      onlyUndescribed: true,
    })
    if (rejected) await notifyRequest(deps, 'request-rejected', rejected)
    return null
  }
  if (described === 'gone') return null
  const record = await deps.requestsRepo.get(request.id)
  if (!record) return null
  if (asked.markOnDescribe) await markRequested(deps, record)
  if (record.status === 'pending') await notifyRequest(deps, 'request-pending', record)
  return record
}

function refusalOf(error: unknown): Pick<RequestTransition, 'rejectionReason' | 'fulfilmentMessage'> | null {
  if (error instanceof RequestItemInvalidError) return { rejectionReason: error.message }
  if (error instanceof BookProviderError || error instanceof MusicProviderError) {
    const failure = metadataProblem(error)
    return failure ? { rejectionReason: failure.detail, fulfilmentMessage: failure.type } : null
  }
  if (error instanceof UpstreamNotFoundError) {
    return { rejectionReason: error.message, fulfilmentMessage: 'request-item-unknown' }
  }
  const status = error instanceof Error && 'status' in error ? error.status : null
  if (error instanceof ResourceNotFoundError || status === 404) {
    return { rejectionReason: 'The metadata service does not know this work.' }
  }
  return null
}

async function markRequested(deps: Deps, request: RequestRecord): Promise<void> {
  const kind = musicRequestTarget(request.mediaKey) ? 'music' : getMediaKeyLibraryKind(request.mediaKey)
  if (!kind) return
  try {
    await saveLibraryState(deps, request.requestedByUserId, { mediaKey: request.mediaKey, kind })
  } catch (error) {
    console.warn(
      JSON.stringify({
        event: 'request.mark.failed',
        mediaKey: request.mediaKey,
        message: error instanceof Error ? error.message : String(error),
      }),
    )
  }
}

export async function getOwnRequestPolicy(deps: Deps, actor: RequestActor, now: number): Promise<OwnRequestPolicy> {
  if (actor.isAdmin) return { autoApprove: true, weeklyQuotas: {} }
  const policy = await deps.userSettings.get(actor.userId, 'request_policy')
  if (!policy) return { autoApprove: false, weeklyQuotas: {} }
  const limited = REQUEST_KINDS.filter((kind) => policy.weeklyQuotas[kind] !== null)
  const made = limited.length ? await deps.requestsRepo.listMadeSince(actor.userId, now - QUOTA_WINDOW_MS) : []
  const weeklyQuotas: OwnRequestPolicy['weeklyQuotas'] = {}
  for (const kind of limited) {
    const limit = policy.weeklyQuotas[kind] as number
    const createdAts = made.filter((request) => request.kind === kind).map((request) => request.createdAt)
    const verdict = quotaVerdict(limit, createdAts, now)
    weeklyQuotas[kind] = verdict.allowed
      ? { limit, remaining: limit - createdAts.filter((at) => at > now - QUOTA_WINDOW_MS).length, retryAt: null }
      : { limit, remaining: 0, retryAt: verdict.retryAt === null ? null : new Date(verdict.retryAt).toISOString() }
  }
  return { autoApprove: policy.autoApprove, weeklyQuotas }
}

async function assertWithinQuota(
  deps: Deps,
  userId: string,
  kind: RequestKind,
  limit: number | null,
  now: number,
): Promise<void> {
  if (limit === null) return
  const made = await deps.requestsRepo.listMadeSince(userId, now - QUOTA_WINDOW_MS)
  const sameKind = made.filter((request) => request.kind === kind)
  const verdict = quotaVerdict(
    limit,
    sameKind.map((request) => request.createdAt),
    now,
  )
  if (!verdict.allowed) throw new RequestQuotaExceededError(kind, verdict.limit, verdict.retryAt)
}

export async function listRequests(
  deps: Deps,
  actor: RequestActor,
  input: {
    requestedByUserId?: string
    status?: RequestStatus
    group?: RequestListGroup
    page: number
    pageSize: number
  },
) {
  if (!actor.isAdmin && input.requestedByUserId && input.requestedByUserId !== actor.userId) {
    throw new RequestForbiddenError('You can only list your own requests.')
  }
  return deps.requestsRepo.list({
    ...input,
    includeMetadataRefusals: true,
    requestedByUserId: actor.isAdmin ? input.requestedByUserId : actor.userId,
  })
}

export async function countRequests(
  deps: Deps,
  actor: RequestActor,
  input: { requestedByUserId?: string },
): Promise<RequestCounts> {
  if (!actor.isAdmin && input.requestedByUserId && input.requestedByUserId !== actor.userId) {
    throw new RequestForbiddenError('You can only count your own requests.')
  }
  return deps.requestsRepo.counts({
    requestedByUserId: actor.isAdmin ? input.requestedByUserId : actor.userId,
  })
}

export async function getRequest(deps: Deps, actor: RequestActor, id: string): Promise<RequestRecord> {
  const request = await deps.requestsRepo.get(id)
  if (!request || (!actor.isAdmin && request.requestedByUserId !== actor.userId)) {
    throw new ResourceNotFoundError('Request not found.')
  }
  return request
}

export const requestWithdrawn = defineEvent<{ requestId: string }>('request.withdrawn')

export async function withdrawRequestsOfSubscription(deps: Deps, subscriptionId: string, now = Date.now()) {
  const withdrawn = await deps.requestsRepo.withdrawForSubscription(subscriptionId, now)
  for (const requestId of withdrawn) await deps.events.publish(requestWithdrawn({ requestId }))
  return withdrawn
}

export async function withdrawRequestsOfMember(
  deps: Pick<Deps, 'requestsRepo' | 'events'>,
  removed: { userId: string },
  now = Date.now(),
): Promise<void> {
  const withdrawn = await deps.requestsRepo.withdrawForMember(removed.userId, now)
  for (const requestId of withdrawn) await deps.events.publish(requestWithdrawn({ requestId }))
}

export async function moveSongRequests(
  deps: Pick<Deps, 'requestsRepo' | 'events'>,
  merged: { fromItemId: string; toItemId: string },
  now = Date.now(),
): Promise<void> {
  const withdrawn = await deps.requestsRepo.moveItem(merged.fromItemId, merged.toItemId, now)
  for (const requestId of withdrawn) await deps.events.publish(requestWithdrawn({ requestId }))
}

const RETELL_LIMIT = 50

export async function retellWithdrawals(deps: Deps): Promise<number> {
  const withdrawn = await deps.requestsRepo.listWithdrawnStillFetched(RETELL_LIMIT)
  for (const requestId of withdrawn) await deps.events.publish(requestWithdrawn({ requestId }))
  return withdrawn.length
}

export async function withdrawRequest(deps: Deps, actor: RequestActor, id: string): Promise<void> {
  const request = await getRequest(deps, actor, id)
  if (request.requestedByUserId !== actor.userId) throw new RequestForbiddenError('Only the requester can withdraw it.')
  if (!isWithdrawable(request)) {
    throw new RequestStateConflictError('Only a request that is not downloading can be withdrawn.')
  }
  const statuses: RequestStatus[] = request.status === 'rejected' ? ['rejected'] : ['pending', 'approved']
  if (!(await deps.requestsRepo.withdraw(id, actor.userId, Date.now(), statuses))) {
    throw new RequestStateConflictError('Only a request that is not downloading can be withdrawn.')
  }
  await deps.events.publish(requestWithdrawn({ requestId: id }))
}

export const requestRemoved = defineEvent<{ requestId: string }>('request.removed')

export async function removeRequest(deps: Deps, actor: RequestActor, id: string): Promise<void> {
  const request = await getRequest(deps, actor, id)
  if (request.requestedByUserId !== actor.userId) throw new RequestForbiddenError('Only the requester can remove it.')
  if (request.status !== 'completed') {
    throw new RequestStateConflictError('Only a fulfilled request can be removed.')
  }
  if (!(await deps.requestsRepo.withdraw(id, actor.userId, Date.now(), ['completed']))) {
    throw new RequestStateConflictError('Only a fulfilled request can be removed.')
  }
  await deps.events.publish(requestRemoved({ requestId: id }))
}

export async function cancelRequest(
  deps: Deps,
  actor: RequestActor,
  id: string,
  cancelDownloads: (requestId: string) => Promise<unknown>,
): Promise<void> {
  const request = await getRequest(deps, actor, id)
  if (request.status !== 'approved' || !request.download) {
    throw new RequestStateConflictError('Only a downloading request can be cancelled.')
  }
  await cancelDownloads(request.id)
  if (!(await deps.requestsRepo.withdraw(id, request.requestedByUserId, Date.now(), ['approved']))) {
    throw new RequestStateConflictError('Only a downloading request can be cancelled.')
  }
  await deps.events.publish(requestWithdrawn({ requestId: id }))
}

const TERMINAL_DOWNLOAD = new Set(['completed', 'failed', 'canceled'])

function isWithdrawable(request: RequestRecord): boolean {
  if (request.status === 'pending') return true
  if (request.status === 'rejected') return isRequestMetadataProblem(request.fulfilmentMessage)
  if (request.status !== 'approved') return false
  return !request.download || TERMINAL_DOWNLOAD.has(request.download.status)
}

export function requestStage(request: RequestRecord): RequestStage {
  if (request.status === 'pending' || request.status === 'rejected') return request.status
  const download = request.download
  if (download && !TERMINAL_DOWNLOAD.has(download.status)) return 'downloading'
  if (request.status === 'completed') return 'completed'
  if (download?.status === 'failed' || download?.status === 'canceled') return 'failed'
  if (request.fulfilment) return request.fulfilment
  if (download?.status === 'completed' && request.nextSearchAt !== null) return 'filing'
  return 'searching'
}

export function approveRequest(deps: Deps, actor: RequestActor, id: string): Promise<RequestRecord> {
  return decide(deps, actor, id, { status: 'approved' })
}

export function rejectRequest(
  deps: Deps,
  actor: RequestActor,
  id: string,
  reason: string | null,
): Promise<RequestRecord> {
  return decide(deps, actor, id, { status: 'rejected', rejectionReason: reason })
}

export async function assertRequestFulfillable(
  deps: Deps,
  actor: RequestActor,
  id: string,
  release: { mediaKey: string; title: string },
): Promise<RequestRecord> {
  if (!actor.isAdmin) throw new RequestForbiddenError('Only an administrator can fulfil a request.')
  const request = await deps.requestsRepo.get(id)
  if (!request) throw new ResourceNotFoundError('Request not found.')
  if (request.status !== 'approved') throw new RequestStateConflictError('Only an approved request can be fulfilled.')
  if (requestStage(request) === 'downloading') {
    throw new RequestStateConflictError('The request is already downloading.')
  }
  if (request.mediaKey !== release.mediaKey)
    throw new RequestStateConflictError('The download is for a different item.')
  if (request.seasonNumber !== null && !releaseCoversSeason(release.title, request.seasonNumber)) {
    throw new RequestSeasonMismatchError(
      `The request is for season ${request.seasonNumber}, but the release "${release.title}" does not name that season.`,
    )
  }
  return request
}

async function decide(
  deps: Deps,
  actor: RequestActor,
  id: string,
  patch: { status: 'approved' | 'rejected'; rejectionReason?: string | null },
): Promise<RequestRecord> {
  if (!actor.isAdmin) throw new RequestForbiddenError('Only an administrator can decide on a request.')
  const current = await deps.requestsRepo.get(id)
  if (!current) throw new ResourceNotFoundError('Request not found.')
  if (current.status === patch.status) return current
  if (current.status !== 'pending') throw new RequestStateConflictError('Only a pending request can be decided.')
  const updated = await deps.requestsRepo.transition(id, 'pending', patch, Date.now())
  if (!updated) throw new RequestStateConflictError('Only a pending request can be decided.')
  await notifyRequest(deps, updated.status === 'rejected' ? 'request-rejected' : 'request-approved', updated)
  return updated
}
