import { albumKey, movieKey } from '@server/modules/library'
import { createMemoryLibraryCatalog } from '@server/modules/library/testing'
import { describe, expect, it } from 'vitest'
import { createMemoryRequestsRepo } from '../testing'

const ALBUM = 'mb-b1392450-e666-3926-a536-22c65f834433'

async function setup() {
  const catalog = createMemoryLibraryCatalog()
  const repo = createMemoryRequestsRepo(catalog)
  const film = await catalog.put(movieKey(603), { title: 'The Matrix', year: 1999 })
  const album = await catalog.put(albumKey(ALBUM), { title: 'OK Computer' })
  const ask = (id: string, itemId: string, by = 'alice', status: 'pending' | 'approved' = 'approved') =>
    repo.create({ id, requestedByUserId: by, itemId, createdAt: Number(id.slice(-1)), status, subscriptionId: null })
  return { catalog, repo, film, album, ask }
}

describe('requests read with their items [spec: requests/one-per-work]', () => {
  it('keeps one open request per item, and shows each with its item’s card and newest download', async () => {
    const { repo, film, ask } = await setup()
    const first = await ask('r1', film)
    expect(first).toMatchObject({
      itemType: 'Movie',
      kind: 'movie',
      mediaKey: 'tmdb:movie:603',
      display: { title: 'The Matrix', year: '1999', imageUrl: null },
      release: null,
    })
    expect(await ask('r2', film, 'bob')).toBeNull()
    expect((await repo.findOpen(film))?.id).toBe('r1')

    repo.store.addDownload('r1', { id: 'd1', status: 'failed', title: 'The.Matrix.1999.720p' })
    repo.store.addDownload('r1', { id: 'd2', status: 'running', title: 'The.Matrix.1999.1080p', indexerId: 'knaben' })
    expect(await repo.get('r1')).toMatchObject({
      downloadId: 'd2',
      release: { title: 'The.Matrix.1999.1080p', indexerId: 'knaben', grade: '1080p' },
    })
    expect((await repo.listByDownloads(['d1'])).map((request) => request.id)).toEqual(['r1'])
  })

  it('finds a member’s requests and an item’s by the work’s media key', async () => {
    const { repo, film, album, ask } = await setup()
    await ask('r1', film)
    await ask('r2', album, 'bob', 'pending')
    expect((await repo.listForRequester('alice', ['tmdb:movie:603'])).map((request) => request.id)).toEqual(['r1'])
    expect(await repo.listForRequester('alice', ['tmdb:movie:1'])).toEqual([])
    expect((await repo.listForItems('carol', [`airmeta:album:${ALBUM}`])).map((r) => r.id)).toEqual(['r2'])
    expect(await repo.listForItems('carol', ['tmdb:movie:1'])).toEqual([])
    expect((await repo.listOpenOfTypes(['MusicAlbum'])).map((request) => request.id)).toEqual(['r2'])
  })

  it('counts what a member made this week by its kind, and searches due requests', async () => {
    const { repo, film, album, ask } = await setup()
    await ask('r1', film)
    await ask('r2', album)
    expect(await repo.listMadeSince('alice', 0)).toEqual([
      { kind: 'movie', createdAt: 1 },
      { kind: 'music', createdAt: 2 },
    ])
    await repo.setFulfilment(
      'r2',
      { fulfilment: 'waiting', fulfilmentMessage: 'no-release', lastSearchedAt: 1, nextSearchAt: 5 },
      1,
    )
    expect((await repo.listDue(5, 10)).map((request) => request.id)).toEqual(['r1', 'r2'])
    expect((await repo.listDue(4, 10)).map((request) => request.id)).toEqual(['r1'])
    expect((await repo.transition('r1', 'approved', { status: 'completed' }, 3))?.status).toBe('completed')
    expect((await repo.list({ page: 1, pageSize: 10, status: 'completed' })).total).toBe(1)
  })

  it('counts a page’s tabs in one call', async () => {
    const { repo, catalog, film, ask } = await setup()
    const other = await catalog.put(movieKey(605), { title: 'Another Film', year: 2000 })
    await ask('r1', film, 'alice', 'approved')
    await ask('r2', other, 'bob', 'pending')
    expect(await repo.counts({ requestedByUserId: 'alice' })).toEqual({
      active: 1,
      completed: 0,
      rejected: 0,
      pending: 0,
      attention: 0,
    })
    expect(await repo.counts({})).toEqual({
      active: 2,
      completed: 0,
      rejected: 0,
      pending: 1,
      attention: 0,
    })
    repo.store.addDownload('r1', { id: 'd-canceled', status: 'canceled' })
    expect((await repo.counts({})).attention).toBe(1)
    expect((await repo.list({ page: 1, pageSize: 10, group: 'attention' })).items.map((item) => item.id)).toEqual([
      'r1',
    ])
  })

  it('leaves out a request for an item the catalog cannot name yet, keeping pages and totals whole [spec: requests/unidentified-item]', async () => {
    const catalog = createMemoryLibraryCatalog()
    const repo = createMemoryRequestsRepo(catalog)
    const film = await catalog.put(movieKey(603), { title: 'The Matrix', year: 1999 })
    const other = await catalog.put(movieKey(604), { title: 'The Matrix Reloaded', year: 2003 })
    const legacy = await catalog.put(
      { type: 'Book', provider: 'elsewhere', externalId: '35947257' },
      { title: '乡村教师' },
    )
    expect((await catalog.views([legacy])).get(legacy)?.mediaKey).toBeNull()
    const add = (id: string, itemId: string, createdAt: number) =>
      repo.store.create({ id, requestedByUserId: 'alice', itemId, createdAt, status: 'approved', subscriptionId: null })
    await add('r1', film, 1)
    await add('r2', other, 2)
    await add('r3', legacy, 3)

    expect(await repo.list({ page: 1, pageSize: 1 })).toMatchObject({ items: [{ id: 'r2' }], total: 2 })
    expect(await repo.list({ page: 2, pageSize: 1 })).toMatchObject({ items: [{ id: 'r1' }], total: 2 })
    expect(await repo.list({ page: 3, pageSize: 1 })).toEqual({ items: [], total: 2 })
    expect(await repo.get('r3')).toBeNull()
    expect((await repo.listDue(10, 10)).map((request) => request.id)).toEqual(['r1', 'r2'])
  })

  it('lets a follow adopt its member’s requests and withdraws those not downloading when it ends', async () => {
    const { repo, film, album, ask } = await setup()
    await ask('r1', film)
    await ask('r2', album)
    await repo.adoptForSubscription('follow-1', ['r1', 'r2'], 2)
    repo.store.addDownload('r1', { id: 'd1', status: 'running' })
    expect(await repo.withdrawForSubscription('follow-1', 3)).toEqual(['r2'])
    expect((await repo.get('r1'))?.subscriptionId).toBe('follow-1')
    expect(await repo.get('r2')).toBeNull()
    expect(await repo.withdraw('r1', 'bob', 4, ['approved'])).toBe(false)
    expect(await repo.withdraw('r1', 'alice', 4, ['approved'])).toBe(true)
    expect(await repo.countMadeSinceByUser(0)).toEqual(new Map())
  })

  it('lists a subscription’s open requests and moves only the ones it still owns', async () => {
    const { repo, catalog, film, album } = await setup()
    const other = await catalog.put(movieKey(604), { title: 'Another Film' })
    const third = await catalog.put(movieKey(606), { title: 'Third Film' })
    const add = (id: string, itemId: string, subscriptionId: string, status: 'pending' | 'approved' = 'pending') =>
      repo.create({ id, requestedByUserId: 'alice', itemId, createdAt: 1, status, subscriptionId })
    await add('r1', film, 'a')
    await add('r2', album, 'c')
    await add('r3', other, 'a')
    await repo.transition('r3', 'pending', { status: 'completed' }, 2)
    await add('r4', third, 'a')
    await repo.withdraw('r4', 'alice', 2, ['pending'])

    expect((await repo.listOpenForSubscription('a')).map((request) => request.id)).toEqual(['r1'])

    await repo.moveForSubscription('a', 'b', ['r1', 'r2', 'r4'], 3)
    expect((await repo.get('r1'))?.subscriptionId).toBe('b')
    expect((await repo.get('r2'))?.subscriptionId).toBe('c')
    expect(repo.store.rows.get('r4')?.subscriptionId).toBe('a')
    expect(await repo.get('r4')).toBeNull()
  })

  it('says which works a request names, which the sweep of works nothing needs keeps', async () => {
    const { repo, film, album, ask } = await setup()
    await ask('r1', film)
    expect(await repo.keptItems([film, album])).toEqual(new Set([film]))
  })

  it('withdraws only a member’s open requests', async () => {
    const { repo, film, album, ask } = await setup()
    await ask('r1', film, 'alice', 'pending')
    await ask('r2', album, 'bob', 'approved')
    expect(await repo.withdrawForMember('alice', 9)).toEqual(['r1'])
    expect(await repo.get('r1')).toBeNull()
    expect(await repo.get('r2')).not.toBeNull()
    expect(await repo.withdrawForMember('alice', 10)).toEqual([])
  })

  it('moves a merged song’s requests to the song it became, withdrawing a second open one [spec: music/playlists/one-song]', async () => {
    const { repo, film, album, ask } = await setup()
    await ask('r1', film)
    await ask('r2', album, 'bob')
    expect(await repo.moveItem(film, album, 5)).toEqual(['r1'])
    expect(await repo.get('r1')).toBeNull()
    expect(await repo.get('r2')).not.toBeNull()
    expect(await repo.moveItem(film, album, 6)).toEqual([])
  })
})
