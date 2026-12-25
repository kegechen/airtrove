import type { Env } from '@server/env'
import { MetadataBusyError, ResourceNotFoundError, UpstreamNotFoundError } from '@server/kernel/errors'
import { createMemoryUserSettings } from '@server/modules/identity/testing'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { MusicProviderError } from '@server/modules/metadata'
import { createMemorySiteSettings } from '@server/modules/platform'
import { memoryPlaylists, memorySongs } from '@server/test-support/memory-music'
import { plainlyRequested } from '@server/test-support/requested-items'
import { describe, expect, it, vi } from 'vitest'
import { createMemoryRequestsRepo } from '../testing'
import type { Deps } from './deps'
import { notifyRequest } from './notifications'
import { requestPlaylist } from './playlist-requests'
import { fulfilRequest } from './request-fulfilment'
import {
  approveRequest,
  assertRequestFulfillable,
  cancelRequest,
  countRequests,
  createRequest,
  describeRequest,
  getOwnRequestPolicy,
  getRequest,
  listRequests,
  moveSongRequests,
  RequestAlreadyOpenError,
  RequestForbiddenError,
  RequestItemInvalidError,
  RequestQuotaExceededError,
  RequestSeasonMismatchError,
  RequestStateConflictError,
  rejectRequest,
  removeRequest,
  requestRemoved,
  requestStage,
  retellWithdrawals,
  withdrawRequest,
  withdrawRequestsOfMember,
} from './requests'

const alice = { userId: 'alice', isAdmin: false }
const bob = { userId: 'bob', isAdmin: false }
const admin = { userId: 'admin', isAdmin: true }

async function made(deps: Deps, ...args: Parameters<typeof createRequest> extends [Deps, ...infer R] ? R : never) {
  const created = await createRequest(deps, ...args)
  return (await describeRequest(deps, created)) ?? created
}

vi.mock('./notifications', async (original) => {
  const actual = await original<typeof import('./notifications')>()
  return { ...actual, notifyRequest: vi.fn(actual.notifyRequest) }
})

function createDeps() {
  const libraryCatalog = createMemoryLibraryCatalog()
  const requestsRepo = createMemoryRequestsRepo(libraryCatalog)
  const deps = {
    requestsRepo,
    libraryCatalog,
    userSettings: createMemoryUserSettings(),
    siteSettings: createMemorySiteSettings(),
    mediaKinds: plainlyRequested(),
    events: { publish: vi.fn(async () => undefined) },
  } as unknown as Deps
  return { deps, requestsRepo, libraryCatalog }
}

describe('requests', () => {
  it('enqueues all 54 approved songs on a playlist before the request returns', async () => {
    const { deps } = createDeps()
    const enqueue = vi.fn<NonNullable<Deps['requestFulfilmentQueue']>['enqueue']>(async () => undefined)
    deps.requestFulfilmentQueue = { enqueue }
    deps.userSettings = createMemoryUserSettings({
      [alice.userId]: {
        request_policy: { autoApprove: true, weeklyQuotas: { movie: null, tv: null, music: null, book: null } },
      },
    })
    const songs = memorySongs(
      Array.from({ length: 54 }, (_, index) => ({ provider: 'netease', externalId: String(index + 1) })),
    )
    const playlists = memoryPlaylists(songs)
    deps.playlistsRepo = playlists.repo
    const list = await playlists.repo.create({
      ownerUserId: alice.userId,
      name: '54 songs',
      itemIds: Array.from({ length: 54 }, (_, index) => `song-${index + 1}`),
    })

    await expect(requestPlaylist(deps, alice, list.id)).resolves.toEqual({ requested: 54, remaining: 0 })
    const rows = await deps.requestsRepo.listDue(Number.MAX_SAFE_INTEGER, 54)
    expect(rows).toHaveLength(54)
    expect(enqueue).toHaveBeenCalledTimes(54)
    expect(enqueue.mock.calls.flat()).toEqual(
      expect.arrayContaining(rows.map(({ id }) => ({ requestId: id, directSong: true }))),
    )
  })

  it('keeps an approved request immediately due if its queue send fails', async () => {
    const { deps } = createDeps()
    const enqueue = vi.fn(async () => {
      throw new Error('Queue is unavailable')
    })
    deps.requestFulfilmentQueue = { enqueue }
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const created = await createRequest(deps, admin, { mediaKey: 'tmdb:movie:1' }, 100)
    expect(enqueue).toHaveBeenCalledExactlyOnceWith({ requestId: created.id })
    expect(await deps.requestsRepo.listDue(100, 20)).toMatchObject([{ id: created.id, nextSearchAt: 100 }])
    expect(error).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('request.fulfilment.enqueue_failed'))
    error.mockRestore()
  })

  it('refuses a second request for an AirMeta song already requested under its source catalog item', async () => {
    const { deps, libraryCatalog } = createDeps()
    const source = await made(deps, admin, { mediaKey: 'netease:track:501', sourceTrackId: 'track-501' })
    const mediaKey = 'airmeta:song:am-song'
    vi.spyOn(libraryCatalog, 'itemIdsOf').mockResolvedValue(new Map([[mediaKey, [source.itemId as string]]]))
    await expect(createRequest(deps, admin, { mediaKey })).rejects.toMatchObject({ openRequestId: source.id })
  })

  it("refuses a member's request beyond their weekly quota for its kind [spec: users/weekly-quota]", async () => {
    const { deps } = createDeps()
    const quotas = { movie: 1, tv: null, music: null, book: 0 }
    const unlimited = { movie: null, tv: null, music: null, book: null }
    deps.userSettings = createMemoryUserSettings({
      [alice.userId]: { request_policy: { autoApprove: false, weeklyQuotas: quotas } },
      [bob.userId]: { request_policy: { autoApprove: true, weeklyQuotas: unlimited } },
    })
    const first = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    const refused = createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })
    await expect(refused).rejects.toBeInstanceOf(RequestQuotaExceededError)
    await expect(refused).rejects.toMatchObject({
      kind: 'movie',
      limit: 1,
      retryAt: first.createdAt + 7 * 24 * 60 * 60 * 1000,
      message: expect.stringContaining('1 movie request for this week'),
    })
    await expect(createRequest(deps, alice, { mediaKey: 'airmeta:book:ol-OL1W' })).rejects.toMatchObject({
      kind: 'book',
      limit: 0,
      retryAt: null,
    })
    await expect(createRequest(deps, alice, { mediaKey: 'tmdb:tv:1', seasonNumber: 1 })).resolves.toBeTruthy()
    await withdrawRequest(deps, alice, first.id)
    await expect(createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })).resolves.toMatchObject({ status: 'pending' })
    await expect(createRequest(deps, bob, { mediaKey: 'tmdb:movie:3' })).resolves.toMatchObject({ status: 'approved' })
    await expect(createRequest(deps, admin, { mediaKey: 'tmdb:movie:4' })).resolves.toMatchObject({
      status: 'approved',
    })
  })

  it("counts a song against the member's weekly music quota [spec: users/weekly-quota]", async () => {
    const { deps } = createDeps()
    deps.userSettings = createMemoryUserSettings({
      [alice.userId]: {
        request_policy: { autoApprove: false, weeklyQuotas: { movie: null, tv: null, music: 1, book: null } },
      },
    })
    await createRequest(deps, alice, { mediaKey: 'airmeta:song:mb-a74b1b7f-71a5-4011-9441-d0b5e4122711' })
    await expect(
      createRequest(deps, alice, { mediaKey: 'airmeta:album:mb-b84b1b7f-71a5-4011-9441-d0b5e4122712' }),
    ).rejects.toMatchObject({ kind: 'music', limit: 1 })
    expect((await getOwnRequestPolicy(deps, alice, Date.now())).weeklyQuotas.music).toMatchObject({ remaining: 0 })
  })

  it('tells a member their own weekly quota: what is left and when the next frees up [spec: users/weekly-quota]', async () => {
    const { deps } = createDeps()
    deps.userSettings = createMemoryUserSettings({
      [alice.userId]: {
        request_policy: { autoApprove: true, weeklyQuotas: { movie: 2, tv: 1, music: null, book: 0 } },
      },
    })
    await expect(getOwnRequestPolicy(deps, alice, Date.now())).resolves.toEqual({
      autoApprove: true,
      weeklyQuotas: {
        movie: { limit: 2, remaining: 2, retryAt: null },
        tv: { limit: 1, remaining: 1, retryAt: null },
        book: { limit: 0, remaining: 0, retryAt: null },
      },
    })
    const film = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    const season = await createRequest(deps, alice, { mediaKey: 'tmdb:tv:1', seasonNumber: 1 })
    const own = await getOwnRequestPolicy(deps, alice, Date.now())
    expect(own.weeklyQuotas.movie).toEqual({ limit: 2, remaining: 1, retryAt: null })
    expect(own.weeklyQuotas.tv).toEqual({
      limit: 1,
      remaining: 0,
      retryAt: new Date(season.createdAt + 7 * 24 * 60 * 60 * 1000).toISOString(),
    })
    expect(film.status).toBe('approved')
    await expect(getOwnRequestPolicy(deps, admin, Date.now())).resolves.toEqual({ autoApprove: true, weeklyQuotas: {} })
    deps.userSettings = createMemoryUserSettings()
    await expect(getOwnRequestPolicy(deps, alice, Date.now())).resolves.toEqual({
      autoApprove: false,
      weeklyQuotas: {},
    })
  })

  it('a user requests a film and sees it as pending; a second open request for it is refused [spec: requests/one-per-work]', async () => {
    const { deps } = createDeps()
    const created = await made(deps, alice, { mediaKey: 'tmdb:movie:438631' })
    expect(created).toMatchObject({
      requestedByUserId: 'alice',
      status: 'pending',
      itemType: 'Movie',
      mediaKey: 'tmdb:movie:438631',
      seasonNumber: null,
      display: { title: 'tmdb:movie:438631', year: null, imageUrl: null },
    })

    const mine = await listRequests(deps, alice, { page: 1, pageSize: 20 })
    expect(mine.items.map((item) => [item.id, item.status])).toEqual([[created.id, 'pending']])

    await expect(createRequest(deps, alice, { mediaKey: 'tmdb:movie:438631' })).rejects.toBeInstanceOf(
      RequestAlreadyOpenError,
    )
    await expect(createRequest(deps, bob, { mediaKey: 'tmdb:movie:438631' })).rejects.toMatchObject({
      constructor: RequestAlreadyOpenError,
      openRequestId: created.id,
    })
    await withdrawRequest(deps, alice, created.id)
    await expect(createRequest(deps, bob, { mediaKey: 'tmdb:movie:438631' })).resolves.toMatchObject({
      requestedByUserId: 'bob',
      status: 'pending',
    })
  })

  it('refuses an artist or an author, which is followed, not requested [spec: follows/unfollow-withdraws-requests]', async () => {
    const { deps } = createDeps()
    await expect(
      createRequest(deps, alice, { mediaKey: 'airmeta:artist:mb-a74b1b7f-71a5-4011-9441-d0b5e4122711' }),
    ).rejects.toThrow('An artist is followed, not requested.')
    await expect(createRequest(deps, alice, { mediaKey: 'airmeta:author:ol-OL31353A' })).rejects.toThrow(
      'An author is followed, not requested.',
    )
  })

  it('asks for the item a work names: a season, an album, a song, a book whole or its audiobook', async () => {
    const { deps } = createDeps()
    const season = await made(deps, alice, { mediaKey: 'tmdb:tv:81723', seasonNumber: 3 })
    expect(season).toMatchObject({ itemType: 'Season', kind: 'tv', mediaKey: 'tmdb:tv:81723', seasonNumber: 3 })
    const album = await made(deps, alice, {
      mediaKey: 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433',
      subscriptionId: 'follow-1',
    })
    expect(album).toMatchObject({ itemType: 'MusicAlbum', kind: 'music', subscriptionId: 'follow-1' })
    const song = await made(deps, alice, {
      mediaKey: 'airmeta:song:mb-11111111-1111-4111-8111-111111111111',
    })
    expect(song).toMatchObject({
      itemType: 'Audio',
      kind: 'music',
      mediaKey: 'airmeta:song:mb-11111111-1111-4111-8111-111111111111',
      subscriptionId: null,
    })
    const book = await made(deps, bob, { mediaKey: 'airmeta:book:ol-OL27448W' })
    expect(book).toMatchObject({ itemType: 'Book', kind: 'book', bookFormat: null })
    const audiobook = await made(deps, bob, { mediaKey: 'airmeta:book:ol-OL27448W', bookFormat: 'audiobook' })
    expect(audiobook).toMatchObject({
      itemType: 'AudioBook',
      kind: 'book',
      mediaKey: 'airmeta:book:ol-OL27448W',
      bookFormat: 'audiobook',
    })
    expect(new Set([season, album, song, book, audiobook].map((request) => request.itemId)).size).toBe(5)

    await expect(createRequest(deps, alice, { mediaKey: 'tmdb:tv:81723' })).rejects.toBeInstanceOf(
      RequestItemInvalidError,
    )
    await expect(createRequest(deps, alice, { mediaKey: 'tmdb:movie:1', seasonNumber: 1 })).rejects.toBeInstanceOf(
      RequestItemInvalidError,
    )
    await expect(createRequest(deps, alice, { mediaKey: 'spotify:track:1' })).rejects.toBeInstanceOf(
      RequestItemInvalidError,
    )
    await expect(createRequest(deps, bob, { mediaKey: 'tmdb:movie:5', bookFormat: 'audiobook' })).rejects.toThrow(
      'Only a book takes a format.',
    )
  })

  it('users see only their own requests and administrators see every request', async () => {
    const { deps } = createDeps()
    const fromAlice = await made(deps, alice, { mediaKey: 'tmdb:movie:1' })
    const fromBob = await made(deps, bob, { mediaKey: 'tmdb:movie:2' })

    expect((await listRequests(deps, alice, { page: 1, pageSize: 20 })).items.map((item) => item.id)).toEqual([
      fromAlice.id,
    ])
    await expect(listRequests(deps, alice, { requestedByUserId: 'bob', page: 1, pageSize: 20 })).rejects.toBeInstanceOf(
      RequestForbiddenError,
    )
    expect((await listRequests(deps, alice, { requestedByUserId: 'alice', page: 1, pageSize: 20 })).items).toHaveLength(
      1,
    )
    expect((await listRequests(deps, admin, { page: 1, pageSize: 20 })).items.map((item) => item.id).sort()).toEqual(
      [fromAlice.id, fromBob.id].sort(),
    )
    expect(
      (await listRequests(deps, admin, { requestedByUserId: 'bob', page: 1, pageSize: 20 })).items.map(
        (item) => item.id,
      ),
    ).toEqual([fromBob.id])

    await expect(getRequest(deps, alice, fromBob.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(getRequest(deps, admin, fromBob.id)).resolves.toMatchObject({ id: fromBob.id })
  })

  it('counts a page’s tabs, a member only their own', async () => {
    const { deps } = createDeps()
    await made(deps, alice, { mediaKey: 'tmdb:movie:1' })
    await made(deps, bob, { mediaKey: 'tmdb:movie:2' })

    expect(await countRequests(deps, alice, {})).toEqual({
      active: 1,
      completed: 0,
      rejected: 0,
      pending: 1,
      attention: 0,
    })
    await expect(countRequests(deps, alice, { requestedByUserId: 'bob' })).rejects.toBeInstanceOf(RequestForbiddenError)
    expect(await countRequests(deps, alice, { requestedByUserId: 'alice' })).toMatchObject({ active: 1, pending: 1 })
    expect(await countRequests(deps, admin, {})).toMatchObject({ active: 2, pending: 2 })
    expect(await countRequests(deps, admin, { requestedByUserId: 'bob' })).toMatchObject({ active: 1, pending: 1 })
  })

  it('administrators approve or reject pending requests with a reason', async () => {
    const { deps } = createDeps()
    const first = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    const second = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })

    await expect(approveRequest(deps, alice, first.id)).rejects.toBeInstanceOf(RequestForbiddenError)
    expect((await approveRequest(deps, admin, first.id)).status).toBe('approved')
    expect((await approveRequest(deps, admin, first.id)).status).toBe('approved')
    await expect(rejectRequest(deps, admin, first.id, null)).rejects.toBeInstanceOf(RequestStateConflictError)

    const rejected = await rejectRequest(deps, admin, second.id, 'Quality too low')
    expect(rejected).toMatchObject({ status: 'rejected', rejectionReason: 'Quality too low' })
    expect((await getRequest(deps, alice, second.id)).rejectionReason).toBe('Quality too low')
    expect((await listRequests(deps, admin, { status: 'pending', page: 1, pageSize: 1 })).total).toBe(0)

    await expect(approveRequest(deps, admin, crypto.randomUUID())).rejects.toBeInstanceOf(ResourceNotFoundError)
  })

  it('cancels a downloading request: its download stops and the request is withdrawn', async () => {
    const { deps, requestsRepo } = createDeps()
    const asked = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    const cancel = vi.fn(async () => undefined)
    await expect(cancelRequest(deps, alice, asked.id, cancel)).rejects.toBeInstanceOf(RequestStateConflictError)
    await approveRequest(deps, admin, asked.id)
    requestsRepo.store.addDownload(asked.id, { id: 'download-1', userId: 'admin', status: 'running' })
    await expect(cancelRequest(deps, bob, asked.id, cancel)).rejects.toBeInstanceOf(ResourceNotFoundError)
    await cancelRequest(deps, alice, asked.id, cancel)
    expect(cancel).toHaveBeenCalledWith(asked.id)
    expect(await requestsRepo.get(asked.id)).toBeNull()
    expect(deps.events.publish).toHaveBeenCalledWith({ name: 'request.withdrawn', payload: { requestId: asked.id } })

    const again = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })
    await approveRequest(deps, admin, again.id)
    requestsRepo.store.addDownload(again.id, { id: 'download-2', userId: 'alice', status: 'failed' })
    vi.spyOn(requestsRepo, 'withdraw').mockResolvedValueOnce(false)
    await expect(cancelRequest(deps, admin, again.id, cancel)).rejects.toBeInstanceOf(RequestStateConflictError)
    expect(cancel).toHaveBeenCalledTimes(2)
  })

  it('says where a request stands in one value', async () => {
    const { deps, requestsRepo } = createDeps()
    const asked = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    expect(requestStage(asked)).toBe('pending')
    const approved = await approveRequest(deps, admin, asked.id)
    expect(requestStage(approved)).toBe('searching')
    expect(requestStage({ ...approved, fulfilment: 'waiting' })).toBe('waiting')
    requestsRepo.store.addDownload(asked.id, { id: 'd', status: 'running' })
    const downloading = await getRequest(deps, admin, asked.id)
    expect(requestStage(downloading)).toBe('downloading')
    requestsRepo.store.addDownload(asked.id, { id: 'd2', status: 'failed' })
    const failed = await getRequest(deps, admin, asked.id)
    expect(requestStage(failed)).toBe('failed')
    expect(requestStage({ ...failed, status: 'completed' })).toBe('completed')
    expect(requestStage({ ...failed, status: 'rejected' })).toBe('rejected')
    requestsRepo.store.addDownload(asked.id, { id: 'd2-canceled', status: 'canceled' })
    const canceled = await getRequest(deps, admin, asked.id)
    expect(requestStage(canceled)).toBe('failed')
    requestsRepo.store.addDownload(asked.id, { id: 'd3', status: 'completed' })
    const filing = await getRequest(deps, admin, asked.id)
    expect(requestStage({ ...filing, nextSearchAt: Date.now() })).toBe('filing')
    expect(requestStage({ ...filing, nextSearchAt: null })).toBe('searching')
  })

  it('surfaces a decision that lost a race as a conflict', async () => {
    const { deps, requestsRepo } = createDeps()
    const created = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    vi.spyOn(requestsRepo, 'transition').mockResolvedValueOnce(null)
    await expect(approveRequest(deps, admin, created.id)).rejects.toBeInstanceOf(RequestStateConflictError)
  })

  it('only the requester withdraws a request that is not downloading', async () => {
    const { deps, requestsRepo } = createDeps()
    const pending = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    await expect(withdrawRequest(deps, bob, pending.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(withdrawRequest(deps, admin, pending.id)).rejects.toBeInstanceOf(RequestForbiddenError)
    await withdrawRequest(deps, alice, pending.id)
    expect((await listRequests(deps, alice, { page: 1, pageSize: 20 })).total).toBe(0)
    const again = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })

    await approveRequest(deps, admin, again.id)
    requestsRepo.store.addDownload(again.id, { id: 'download-1', status: 'running' })
    await expect(withdrawRequest(deps, alice, again.id)).rejects.toBeInstanceOf(RequestStateConflictError)
    requestsRepo.store.downloads.delete('download-1')
    await withdrawRequest(deps, alice, again.id)
    expect(vi.mocked(deps.events.publish).mock.calls).toEqual([
      [{ name: 'request.withdrawn', payload: { requestId: pending.id } }],
      [{ name: 'request.withdrawn', payload: { requestId: again.id } }],
    ])

    const raced = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })
    vi.spyOn(requestsRepo, 'withdraw').mockResolvedValueOnce(false)
    await expect(withdrawRequest(deps, alice, raced.id)).rejects.toBeInstanceOf(RequestStateConflictError)
  })

  it('only the requester removes a fulfilled request, leaving their other requests alone', async () => {
    const { deps, requestsRepo } = createDeps()
    const completed = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    await approveRequest(deps, admin, completed.id)
    await requestsRepo.store.transition(completed.id, 'approved', { status: 'completed' }, Date.now())
    const other = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })
    const foreign = await createRequest(deps, bob, { mediaKey: 'tmdb:movie:3' })
    await approveRequest(deps, admin, foreign.id)
    await requestsRepo.store.transition(foreign.id, 'approved', { status: 'completed' }, Date.now())

    await expect(removeRequest(deps, bob, completed.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
    await expect(removeRequest(deps, admin, completed.id)).rejects.toBeInstanceOf(RequestForbiddenError)
    await expect(removeRequest(deps, alice, other.id)).rejects.toBeInstanceOf(RequestStateConflictError)

    await removeRequest(deps, alice, completed.id)
    expect(await requestsRepo.get(completed.id)).toBeNull()
    expect((await requestsRepo.get(other.id))?.status).toBe('pending')
    expect((await requestsRepo.get(foreign.id))?.status).toBe('completed')
    expect(deps.events.publish).toHaveBeenCalledWith(requestRemoved({ requestId: completed.id }))

    vi.spyOn(requestsRepo, 'withdraw').mockResolvedValueOnce(false)
    const raced = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:4' })
    await approveRequest(deps, admin, raced.id)
    await requestsRepo.store.transition(raced.id, 'approved', { status: 'completed' }, Date.now())
    await expect(removeRequest(deps, alice, raced.id)).rejects.toBeInstanceOf(RequestStateConflictError)
  })

  it('tells again of a withdrawal whose downloads still fetch for its requester', async () => {
    const { deps, requestsRepo } = createDeps()
    const kept = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    const gone = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })
    const told = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:3' })
    requestsRepo.store.addDownload(kept.id, { id: 'd-kept', status: 'failed', forUserId: 'alice' })
    requestsRepo.store.addDownload(gone.id, { id: 'd-gone', status: 'failed', forUserId: 'alice' })
    requestsRepo.store.addDownload(told.id, { id: 'd-told', status: 'failed', forUserId: null })
    await requestsRepo.withdraw(gone.id, 'alice', 1, ['pending'])
    await requestsRepo.withdraw(told.id, 'alice', 1, ['pending'])
    expect(await retellWithdrawals(deps)).toBe(1)
    expect(deps.events.publish).toHaveBeenCalledWith({ name: 'request.withdrawn', payload: { requestId: gone.id } })
  })

  it('an administrator fulfils only an approved request that is not already downloading, with a release for its item [spec: requests/fulfil]', async () => {
    const { deps, requestsRepo } = createDeps()
    const request = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    const release = { mediaKey: 'tmdb:movie:1', title: 'Film.2024.1080p' }

    await expect(assertRequestFulfillable(deps, admin, request.id, release)).rejects.toBeInstanceOf(
      RequestStateConflictError,
    )
    await approveRequest(deps, admin, request.id)
    await expect(assertRequestFulfillable(deps, alice, request.id, release)).rejects.toBeInstanceOf(
      RequestForbiddenError,
    )
    await expect(
      assertRequestFulfillable(deps, admin, request.id, { ...release, mediaKey: 'tmdb:movie:2' }),
    ).rejects.toBeInstanceOf(RequestStateConflictError)
    await expect(assertRequestFulfillable(deps, admin, crypto.randomUUID(), release)).rejects.toBeInstanceOf(
      ResourceNotFoundError,
    )
    requestsRepo.store.addDownload(request.id, { id: 'download-1', status: 'running' })
    await expect(assertRequestFulfillable(deps, admin, request.id, release)).rejects.toThrow('already downloading')
    requestsRepo.store.addDownload(request.id, { id: 'download-2', status: 'failed' })
    await assertRequestFulfillable(deps, admin, request.id, release)
  })

  it('a season request is fulfilled only by a release for that season [spec: requests/fulfil]', async () => {
    const { deps } = createDeps()
    const request = await createRequest(deps, alice, { mediaKey: 'tmdb:tv:81723', seasonNumber: 2 })
    await approveRequest(deps, admin, request.id)
    const release = (title: string) => ({ mediaKey: 'tmdb:tv:81723', title })

    for (const title of ['Fake.Series.1399.S01.1080p', 'Fake Series Complete 1080p', 'Fake.Series.S03E02.720p']) {
      await expect(assertRequestFulfillable(deps, admin, request.id, release(title))).rejects.toBeInstanceOf(
        RequestSeasonMismatchError,
      )
    }
    for (const title of ['Fake.Series.S02.1080p', 'Fake.Series.S01-S04.Complete', 'Fake Series Season 2 WEB']) {
      await assertRequestFulfillable(deps, admin, request.id, release(title))
    }
  })

  it('withdraws a removed member’s open requests idempotently and announces each withdrawal', async () => {
    const { deps, requestsRepo } = createDeps()
    const pending = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    const approved = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })
    await approveRequest(deps, admin, approved.id)
    const rejected = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:3' })
    await rejectRequest(deps, admin, rejected.id, 'no')
    const bobs = await createRequest(deps, bob, { mediaKey: 'tmdb:movie:4' })

    await withdrawRequestsOfMember(deps, { userId: alice.userId }, 1234)
    expect(vi.mocked(deps.events.publish).mock.calls).toEqual([
      [{ name: 'request.withdrawn', payload: { requestId: pending.id } }],
      [{ name: 'request.withdrawn', payload: { requestId: approved.id } }],
    ])
    expect(await requestsRepo.get(pending.id)).toBeNull()
    expect(await requestsRepo.get(approved.id)).toBeNull()
    expect(await requestsRepo.get(rejected.id)).toMatchObject({ status: 'rejected' })
    expect(await requestsRepo.get(bobs.id)).toMatchObject({ status: 'pending' })
    expect(requestsRepo.store.rows.get(pending.id)?.deletedAt).toBe(1234)

    vi.mocked(deps.events.publish).mockClear()
    await withdrawRequestsOfMember(deps, { userId: alice.userId }, 5678)
    expect(deps.events.publish).not.toHaveBeenCalled()
    await expect(createRequest(deps, bob, { mediaKey: 'tmdb:movie:1' })).resolves.toMatchObject({
      requestedByUserId: bob.userId,
    })
  })
})

describe('moveSongRequests [spec: music/playlists/one-song]', () => {
  it('announces each request the move withdrew, and nothing when run again', async () => {
    const moveItem = vi
      .fn(async () => ['r1'])
      .mockResolvedValueOnce(['r1'])
      .mockResolvedValueOnce([])
    const publish = vi.fn(async () => undefined)
    const deps = { requestsRepo: { moveItem }, events: { publish } } as unknown as Parameters<
      typeof moveSongRequests
    >[0]
    await moveSongRequests(deps, { fromItemId: 'platform', toItemId: 'song' }, 7)
    await moveSongRequests(deps, { fromItemId: 'platform', toItemId: 'song' }, 8)
    expect(moveItem.mock.calls).toEqual([
      ['platform', 'song', 7],
      ['platform', 'song', 8],
    ])
    expect(publish.mock.calls).toEqual([[{ name: 'request.withdrawn', payload: { requestId: 'r1' } }]])
  })
})

describe('a request recorded before its work is described', () => {
  it('is recorded without describing the work, and refuses a second request for it meanwhile', async () => {
    const { deps } = createDeps()
    const describe = vi.spyOn(deps.mediaKinds.video.request, 'describeRequested')
    const enqueue = vi.fn<NonNullable<Deps['requestFulfilmentQueue']>['enqueue']>(async () => undefined)
    deps.requestFulfilmentQueue = { enqueue }

    const created = await createRequest(deps, alice, { mediaKey: 'tmdb:tv:81723', seasonNumber: 3 }, 100)

    expect(describe).not.toHaveBeenCalled()
    expect(created).toMatchObject({ itemId: null, status: 'pending', kind: 'tv', seasonNumber: 3, nextSearchAt: 100 })
    expect(enqueue).toHaveBeenCalledExactlyOnceWith({ requestId: created.id })
    await expect(createRequest(deps, bob, { mediaKey: 'tmdb:tv:81723', seasonNumber: 3 })).rejects.toMatchObject({
      constructor: RequestAlreadyOpenError,
      openRequestId: created.id,
    })
    await expect(createRequest(deps, bob, { mediaKey: 'tmdb:tv:81723', seasonNumber: 4 })).resolves.toMatchObject({
      seasonNumber: 4,
    })
    expect(await deps.requestsRepo.listForItems(bob.userId, ['tmdb:tv:81723'])).toEqual([
      expect.objectContaining({ seasonNumber: 4 }),
      expect.objectContaining({ id: created.id, status: 'pending' }),
    ])
    expect((await listRequests(deps, alice, { page: 1, pageSize: 20 })).items).toEqual([])
  })

  it('counts against the weekly quota before it is described', async () => {
    const { deps } = createDeps()
    deps.userSettings = createMemoryUserSettings({
      [alice.userId]: {
        request_policy: { autoApprove: false, weeklyQuotas: { movie: 1, tv: null, music: null, book: null } },
      },
    })
    await createRequest(deps, alice, { mediaKey: 'tmdb:movie:1' })
    await expect(createRequest(deps, alice, { mediaKey: 'tmdb:movie:2' })).rejects.toBeInstanceOf(
      RequestQuotaExceededError,
    )
  })

  it('is named once described, and goes on as an approved request', async () => {
    const { deps } = createDeps()
    const created = await createRequest(deps, admin, { mediaKey: 'tmdb:movie:438631' }, 100)
    const described = await describeRequest(deps, created, 200)
    expect(described).toMatchObject({
      itemId: expect.any(String),
      status: 'approved',
      display: { title: 'tmdb:movie:438631' },
      nextSearchAt: 200,
    })
    expect((await listRequests(deps, admin, { page: 1, pageSize: 20 })).items.map((item) => item.id)).toEqual([
      created.id,
    ])
  })

  it('is tried again later while the metadata service is busy', async () => {
    const { deps } = createDeps()
    vi.spyOn(deps.mediaKinds.video.request, 'describeRequested').mockRejectedValueOnce(new MetadataBusyError(120))
    const enqueue = vi.fn<NonNullable<Deps['requestFulfilmentQueue']>['enqueue']>(async () => undefined)
    deps.requestFulfilmentQueue = { enqueue }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const created = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:7' }, 100)

    await expect(describeRequest(deps, created, 1_000)).resolves.toBeNull()

    expect(enqueue).toHaveBeenLastCalledWith({ requestId: created.id }, 120)
    expect(await deps.requestsRepo.get(created.id)).toMatchObject({ itemId: null, nextSearchAt: 121_000 })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('request.describe.deferred'))
    warn.mockRestore()
  })

  it('is refused with its reason when the work cannot be requested', async () => {
    const { deps } = createDeps()
    vi.spyOn(deps.mediaKinds.music.request, 'describeRequested').mockRejectedValueOnce(
      new RequestItemInvalidError('MusicBrainz lists this song on no album.'),
    )
    const created = await createRequest(deps, alice, {
      mediaKey: 'airmeta:song:mb-11111111-1111-4111-8111-111111111111',
    })
    await expect(describeRequest(deps, created)).resolves.toBeNull()
    expect(await deps.requestsRepo.get(created.id)).toMatchObject({
      status: 'rejected',
      rejectionReason: 'MusicBrainz lists this song on no album.',
    })
  })

  it('is refused when the metadata service does not know the work', async () => {
    const { deps } = createDeps()
    vi.spyOn(deps.mediaKinds.music.request, 'describeRequested').mockRejectedValueOnce(
      Object.assign(new Error('Music detail could not be read'), { status: 404 }),
    )
    const created = await createRequest(deps, alice, {
      mediaKey: 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433',
    })
    await describeRequest(deps, created)
    const rejected = await deps.requestsRepo.get(created.id)
    expect(rejected).toMatchObject({
      status: 'rejected',
      rejectionReason: 'The metadata service does not know this work.',
    })
    expect(notifyRequest).toHaveBeenLastCalledWith(deps, 'request-rejected', rejected)
  })

  it.each([
    {
      status: 404,
      code: 'not-found',
      message: 'MusicBrainz has no such release group.',
      problem: 'request-item-unknown',
    },
    { status: 503, code: 'provider-unavailable', message: 'MusicBrainz is disabled.', problem: 'request-source-off' },
  ])('rejects a request with $problem [spec: metadata/request-source-off-or-unknown]', async (failure) => {
    const { deps } = createDeps()
    vi.spyOn(deps.mediaKinds.music.request, 'describeRequested').mockRejectedValueOnce(
      new MusicProviderError(failure.message, failure.status, failure.code),
    )
    const created = await createRequest(deps, alice, {
      mediaKey: 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433',
    })
    await describeRequest(deps, created)
    const rejected = await getRequest(deps, alice, created.id)
    expect(rejected).toMatchObject({
      status: 'rejected',
      display: { title: created.mediaKey, year: null, imageUrl: null },
      fulfilmentMessage: failure.problem,
      rejectionReason: failure.status === 404 ? failure.message : expect.stringContaining('Settings › Metadata'),
      nextSearchAt: null,
    })
    expect(notifyRequest).toHaveBeenLastCalledWith(deps, 'request-rejected', rejected)
    expect((await listRequests(deps, alice, { status: 'rejected', page: 1, pageSize: 20 })).items).toEqual([rejected])
    expect((await deps.requestsRepo.list({ page: 1, pageSize: 20 })).items).toEqual([])
    await expect(withdrawRequest(deps, admin, created.id)).rejects.toBeInstanceOf(RequestForbiddenError)
    await withdrawRequest(deps, alice, created.id)
    await expect(getRequest(deps, alice, created.id)).rejects.toBeInstanceOf(ResourceNotFoundError)
  })

  it('keeps the source detail when a requested film is unknown', async () => {
    const { deps } = createDeps()
    const message = 'The source has no entry for this film.'
    vi.spyOn(deps.mediaKinds.video.request, 'describeRequested').mockRejectedValueOnce(
      new UpstreamNotFoundError(message),
    )
    const created = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:11' })
    await describeRequest(deps, created)
    expect(await getRequest(deps, alice, created.id)).toMatchObject({
      status: 'rejected',
      rejectionReason: message,
      fulfilmentMessage: 'request-item-unknown',
    })
  })

  it('keeps a successfully described request when a concurrent read fails', async () => {
    const { deps } = createDeps()
    const created = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:11' })
    vi.spyOn(deps.mediaKinds.video.request, 'describeRequested').mockImplementationOnce(async () => {
      await describeRequest(deps, created)
      throw new UpstreamNotFoundError('The source has no entry for this film.')
    })
    await describeRequest(deps, created)
    expect(await getRequest(deps, alice, created.id)).toMatchObject({
      itemId: expect.any(String),
      status: 'pending',
      rejectionReason: null,
      fulfilmentMessage: null,
    })
  })

  it('keeps its rejection when a concurrent metadata read defers or succeeds', async () => {
    const { deps } = createDeps()
    const created = await createRequest(
      deps,
      alice,
      {
        mediaKey: 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433',
      },
      1000,
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      vi.spyOn(deps.mediaKinds.music.request, 'describeRequested')
        .mockImplementationOnce(async () => {
          await describeRequest(deps, created, 1000)
          return 'late-item'
        })
        .mockImplementationOnce(async () => {
          await describeRequest(deps, created, 1000)
          throw new MusicProviderError('Upstream unavailable.', 502, 'MUSIC_DETAIL_FAILED')
        })
        .mockRejectedValueOnce(new MusicProviderError('The source is off.', 503, 'provider-unavailable'))
      await describeRequest(deps, created, 1000)
      expect(await getRequest(deps, alice, created.id)).toMatchObject({
        itemId: null,
        status: 'rejected',
        fulfilmentMessage: 'request-source-off',
        nextSearchAt: null,
      })
    } finally {
      warn.mockRestore()
    }
  })

  it('is not described once it is closed', async () => {
    const { deps } = createDeps()
    const describeRequested = vi.spyOn(deps.mediaKinds.video.request, 'describeRequested')
    const created = await createRequest(deps, alice, { mediaKey: 'tmdb:movie:11' })
    await rejectRequest(deps, admin, created.id, 'no')
    await expect(fulfilRequest(deps, {} as Env, created.id)).resolves.toEqual({ kind: 'skipped' })
    expect(describeRequested).not.toHaveBeenCalled()
    expect(await deps.requestsRepo.get(created.id)).toMatchObject({ status: 'rejected', itemId: null })
  })

  it('is tried again later when the work cannot be read for now', async () => {
    const { deps } = createDeps()
    vi.spyOn(deps.mediaKinds.music.request, 'describeRequested').mockRejectedValueOnce(
      Object.assign(new Error('Music detail could not be read'), { status: 502 }),
    )
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const created = await createRequest(
      deps,
      alice,
      { mediaKey: 'airmeta:album:mb-b1392450-e666-3926-a536-22c65f834433' },
      0,
    )
    await describeRequest(deps, created, 1_000)
    expect(await deps.requestsRepo.get(created.id)).toMatchObject({
      status: 'pending',
      itemId: null,
      nextSearchAt: 1_000 + 30 * 60 * 1000,
    })
    warn.mockRestore()
  })

  it('is refused, and its member told, when describing shows the work already has an open request', async () => {
    const { deps } = createDeps()
    const second = await createRequest(deps, bob, { mediaKey: 'tmdb:movie:9' })
    await describeRequest(deps, second)
    const racing = await deps.requestsRepo.create({
      id: 'racing',
      requestedByUserId: 'carol',
      asked: {
        workKey: 'Movie:tmdb-movie:9',
        mediaKey: 'tmdb:movie:9',
        seasonNumber: null,
        bookFormat: null,
        markOnDescribe: false,
      },
      createdAt: 300,
      status: 'pending',
      subscriptionId: null,
    })
    await expect(describeRequest(deps, racing as NonNullable<typeof racing>)).resolves.toBeNull()
    const refused = await deps.requestsRepo.get('racing')
    expect(refused).toMatchObject({
      status: 'rejected',
      rejectionReason: 'This item has already been requested.',
      itemId: (await deps.requestsRepo.get(second.id))?.itemId,
    })
    expect(notifyRequest).toHaveBeenLastCalledWith(deps, 'request-rejected', refused)
  })
})
