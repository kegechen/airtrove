import { type LibraryCatalog, type MemoryLibraryCatalog, mediaKeyOfIds } from '@server/modules/library'
import { isRequestMetadataProblem } from '@shared/types/requests'
import { requestKindOf } from './items'
import type { RequestDownloadRecord, RequestRow, RequestRows, RequestsRepo } from './ports'
import { createRequestsRepo } from './usecases/requests-repo'

const RUNNING = new Set(['queued', 'submitting', 'submitted', 'submissionUnknown', 'running'])

type StoredRow = Omit<RequestRow, 'download'> & { deletedAt: number | null }

export interface MemoryRequestRows extends RequestRows {
  rows: Map<string, StoredRow>
  downloads: Map<string, RequestDownloadRecord & { requestId: string; createdAt: number; forUserId?: string | null }>
  addDownload(
    requestId: string,
    download: Partial<RequestDownloadRecord> & { id: string; forUserId?: string | null },
  ): void
}

export function createMemoryRequestRows(items?: MemoryLibraryCatalog['items']): MemoryRequestRows {
  const rows = new Map<string, StoredRow>()
  const downloads: MemoryRequestRows['downloads'] = new Map()
  let order = 0
  const newestDownload = (requestId: string) =>
    [...downloads.values()]
      .filter((download) => download.requestId === requestId)
      .sort((a, b) => b.createdAt - a.createdAt)[0]
  const toRow = (stored: StoredRow): RequestRow => {
    const { deletedAt: _deletedAt, ...row } = stored
    const download = newestDownload(stored.id)
    if (!download) return { ...row, download: null }
    const { requestId: _requestId, createdAt: _createdAt, ...rest } = download
    return { ...row, download: rest }
  }
  const live = () => [...rows.values()].filter((row) => row.deletedAt === null)
  const keyed = (row: StoredRow) => {
    const item = row.itemId ? items?.get(row.itemId) : undefined
    if (!item) return false
    const top = item.type === 'Season' && item.parentId ? (items?.get(item.parentId) ?? item) : item
    return requestKindOf(item.type) !== null && mediaKeyOfIds(top.type, top.ids) !== null
  }
  const ofWorks = (row: StoredRow, works: { itemIds: readonly string[]; mediaKeys: readonly string[] }) =>
    row.itemId ? works.itemIds.includes(row.itemId) : Boolean(row.asked && works.mediaKeys.includes(row.asked.mediaKey))
  const isOpen = (row: StoredRow) => row.status === 'pending' || row.status === 'approved'
  const newestFirst = (a: RequestRow, b: RequestRow) => b.createdAt - a.createdAt || b.id.localeCompare(a.id)

  return {
    rows,
    downloads,
    addDownload(requestId, download) {
      order += 1
      downloads.set(download.id, {
        userId: rows.get(requestId)?.requestedByUserId ?? 'member',
        status: 'submitted',
        downloadedBytes: 0,
        totalBytes: null,
        title: null,
        indexerId: null,
        completedAt: null,
        ...download,
        requestId,
        createdAt: order,
      })
    },
    async create({ asked, itemId, ...input }) {
      if (itemId && live().some((row) => row.itemId === itemId && isOpen(row))) return null
      if (asked && live().some((row) => !row.itemId && row.asked?.workKey === asked.workKey && isOpen(row))) return null
      const row: StoredRow = {
        ...input,
        itemId: itemId ?? null,
        asked: asked ?? null,
        requesterName: input.requestedByUserId,
        rejectionReason: null,
        fulfilment: null,
        fulfilmentMessage: null,
        fulfilmentDetail: null,
        lastSearchedAt: null,
        nextSearchAt: input.status === 'approved' || asked ? input.createdAt : null,
        nextAirDate: null,
        updatedAt: input.createdAt,
        deletedAt: null,
      }
      rows.set(row.id, row)
      return toRow(row)
    },
    async get(id) {
      const row = rows.get(id)
      return row && row.deletedAt === null ? toRow(row) : null
    },
    async findOpen(itemId) {
      const row = live().find((candidate) => candidate.itemId === itemId && isOpen(candidate))
      return row ? toRow(row) : null
    },
    async findOpenAsked(workKey) {
      const row = live().find(
        (candidate) => !candidate.itemId && candidate.asked?.workKey === workKey && isOpen(candidate),
      )
      return row ? toRow(row) : null
    },
    async describe(id, itemId, now, nextSearchAt) {
      const row = rows.get(id)
      if (!row || row.deletedAt !== null || row.itemId || !isOpen(row)) return 'gone'
      if (live().some((other) => other.itemId === itemId && isOpen(other))) return 'already-open'
      Object.assign(row, { itemId, nextSearchAt, updatedAt: now })
      return 'described'
    },
    async completedForItem(itemId) {
      const item = items?.get(itemId)
      const albumId = item?.type === 'Audio' ? item.parentId : null
      return live()
        .filter((row) => (row.itemId === itemId || row.itemId === albumId) && row.status === 'completed')
        .map(toRow)
    },
    async list(input) {
      const found = live()
        .filter(
          (row) =>
            keyed(row) ||
            (input.includeMetadataRefusals &&
              !row.itemId &&
              row.asked !== null &&
              row.status === 'rejected' &&
              isRequestMetadataProblem(row.fulfilmentMessage)),
        )
        .filter((row) => !input.requestedByUserId || row.requestedByUserId === input.requestedByUserId)
        .filter((row) => !input.status || row.status === input.status)
        .filter((row) => input.group !== 'active' || isOpen(row))
        .map(toRow)
        .filter(
          (row) =>
            input.group !== 'attention' ||
            (row.status === 'approved' &&
              ((!row.download && row.fulfilment !== null) ||
                row.download?.status === 'failed' ||
                row.download?.status === 'canceled')),
        )
        .sort(newestFirst)
      const start = (input.page - 1) * input.pageSize
      return { items: found.slice(start, start + input.pageSize), total: found.length }
    },
    async counts(input) {
      const listed = live()
        .filter(
          (row) =>
            keyed(row) ||
            (!row.itemId &&
              row.asked !== null &&
              row.status === 'rejected' &&
              isRequestMetadataProblem(row.fulfilmentMessage)),
        )
        .filter((row) => !input.requestedByUserId || row.requestedByUserId === input.requestedByUserId)
        .map(toRow)
      const matching = (filter: (row: RequestRow) => boolean) => listed.filter(filter).length
      return {
        active: matching((row) => row.status === 'pending' || row.status === 'approved'),
        completed: matching((row) => row.status === 'completed'),
        rejected: matching((row) => row.status === 'rejected'),
        pending: matching((row) => row.status === 'pending'),
        attention: matching(
          (row) =>
            row.status === 'approved' &&
            ((!row.download && row.fulfilment !== null) ||
              row.download?.status === 'failed' ||
              row.download?.status === 'canceled'),
        ),
      }
    },
    async transition(id, from, patch, now, options) {
      const row = rows.get(id)
      if (!row || row.deletedAt !== null || row.status !== from || (options?.onlyUndescribed && row.itemId)) return null
      Object.assign(row, patch, { updatedAt: now })
      return toRow(row)
    },
    async setFulfilment(id, { fulfilmentDetail, ...patch }, now, expectedUpdatedAt) {
      const row = rows.get(id)
      if (
        row &&
        row.deletedAt === null &&
        row.status !== 'rejected' &&
        (expectedUpdatedAt === undefined || row.updatedAt === expectedUpdatedAt)
      ) {
        Object.assign(row, patch, { fulfilmentDetail: fulfilmentDetail ?? null, updatedAt: now })
      }
    },
    async resumeFulfilment(message, now, nextSearchAt) {
      const resumed = live().filter((row) => row.status === 'approved' && row.fulfilmentMessage === message)
      for (const row of resumed)
        Object.assign(row, { fulfilment: null, fulfilmentMessage: null, nextSearchAt, updatedAt: now })
      return resumed.map((row) => ({ requestId: row.id, directSong: Boolean(row.sourceTrackId) }))
    },
    async withdrawForSubscription(subscriptionId, now) {
      const withdrawn = live().filter(
        (row) =>
          row.subscriptionId === subscriptionId &&
          isOpen(row) &&
          ![...downloads.values()].some((download) => download.requestId === row.id && RUNNING.has(download.status)),
      )
      for (const row of withdrawn) Object.assign(row, { deletedAt: now, updatedAt: now })
      return withdrawn.map((row) => row.id)
    },
    async withdrawForMember(userId, now) {
      const withdrawn = live().filter((row) => row.requestedByUserId === userId && isOpen(row))
      for (const row of withdrawn) Object.assign(row, { deletedAt: now, updatedAt: now })
      return withdrawn.map((row) => row.id)
    },
    async moveItem(fromItemId, toItemId, now) {
      for (const row of rows.values())
        if (row.sourceTrackId === fromItemId) Object.assign(row, { sourceTrackId: toItemId })
      const held = live().some((row) => row.itemId === toItemId && isOpen(row))
      const withdrawn = held ? live().filter((row) => row.itemId === fromItemId && isOpen(row)) : []
      for (const row of withdrawn) Object.assign(row, { deletedAt: now, updatedAt: now })
      for (const row of rows.values())
        if (row.itemId === fromItemId) Object.assign(row, { itemId: toItemId, updatedAt: now })
      return withdrawn.map((row) => row.id)
    },
    async adoptForSubscription(subscriptionId, requestIds, now) {
      for (const row of live())
        if (requestIds.includes(row.id) && row.subscriptionId === null)
          Object.assign(row, { subscriptionId, updatedAt: now })
    },
    async listOpenForSubscription(subscriptionId) {
      return live()
        .filter((row) => row.subscriptionId === subscriptionId && isOpen(row))
        .map(toRow)
    },
    async moveForSubscription(fromSubscriptionId, toSubscriptionId, requestIds, now) {
      for (const row of live())
        if (requestIds.includes(row.id) && row.subscriptionId === fromSubscriptionId)
          Object.assign(row, { subscriptionId: toSubscriptionId, updatedAt: now })
    },
    async listDue(now, limit) {
      return live()
        .filter(
          (row) =>
            (keyed(row) && (row.status === 'approved' || row.status === 'completed')) || (!row.itemId && isOpen(row)),
        )
        .filter((row) => row.nextSearchAt !== null)
        .filter((row) => (row.nextSearchAt as number) <= now)
        .sort((a, b) => (a.nextSearchAt as number) - (b.nextSearchAt as number))
        .slice(0, limit)
        .map(toRow)
    },
    async listForRequester(requestedByUserId, works, options = {}) {
      return [...rows.values()]
        .filter((row) => options.includeWithdrawn || row.deletedAt === null)
        .filter((row) => row.requestedByUserId === requestedByUserId && ofWorks(row, works))
        .map(toRow)
        .sort(newestFirst)
    },
    async listForItems(viewerUserId, works) {
      const closed = (row: RequestRow) => (row.status === 'pending' || row.status === 'approved' ? 0 : 1)
      return live()
        .filter((row) => ofWorks(row, works) && (isOpen(row) || row.requestedByUserId === viewerUserId))
        .map(toRow)
        .sort((a, b) => closed(a) - closed(b) || newestFirst(a, b))
    },
    async listOpen() {
      return live().filter(isOpen).map(toRow)
    },
    async listByDownloads(downloadIds) {
      const ids = new Set(downloadIds.flatMap((id) => downloads.get(id)?.requestId ?? []))
      return live()
        .filter((row) => ids.has(row.id))
        .map(toRow)
    },
    async listWithdrawnStillFetched(limit) {
      const withdrawn = new Set([...rows.values()].filter((row) => row.deletedAt !== null).map((row) => row.id))
      const ids = [...downloads.values()].filter((download) => download.forUserId && withdrawn.has(download.requestId))
      return [...new Set(ids.map((download) => download.requestId))].slice(0, limit)
    },
    async listMadeSince(requestedByUserId, since) {
      return live()
        .filter(
          (row) => row.requestedByUserId === requestedByUserId && row.createdAt >= since && row.status !== 'rejected',
        )
        .map((row) => ({ itemId: row.itemId, workKey: row.asked?.workKey ?? null, createdAt: row.createdAt }))
    },
    async countMadeSinceByUser(since) {
      const counts = new Map<string, number>()
      for (const row of live())
        if (row.createdAt >= since) counts.set(row.requestedByUserId, (counts.get(row.requestedByUserId) ?? 0) + 1)
      return counts
    },
    async keptItems(itemIds) {
      const named = new Set([...rows.values()].flatMap((row) => (row.itemId ? [row.itemId] : [])))
      return new Set(itemIds.filter((itemId) => named.has(itemId)))
    },
    async withdraw(id, requestedByUserId, now, statuses = ['pending']) {
      const row = rows.get(id)
      if (!row || row.deletedAt !== null || row.requestedByUserId !== requestedByUserId) return false
      if (!statuses.includes(row.status)) return false
      Object.assign(row, { deletedAt: now, updatedAt: now })
      return true
    },
  }
}

export function createMemoryRequestsRepo(
  items: Pick<LibraryCatalog, 'views' | 'itemIdsOf'> & Partial<Pick<MemoryLibraryCatalog, 'items'>>,
): RequestsRepo & { store: MemoryRequestRows } {
  const store = createMemoryRequestRows(items.items)
  return { ...createRequestsRepo(store, items), store }
}
