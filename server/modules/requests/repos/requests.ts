import type { createDb } from '@server/db/client'
import { rowsPerStatement } from '@server/db/client'
import { downloads, jfMediaItems, requests, user } from '@server/db/schema'
import type { RejectionReason } from '@shared/fulfilment-rules'
import {
  REQUEST_METADATA_PROBLEMS,
  type RequestCounts,
  type RequestListGroup,
  type RequestStatus,
} from '@shared/types/requests'
import { and, asc, count, desc, eq, gte, inArray, isNotNull, isNull, lte, ne, or, type SQL, sql } from 'drizzle-orm'
import type { RequestDownloadRecord, RequestRow, RequestRows } from '../ports'

type Db = ReturnType<typeof createDb>
type RequestTableRow = typeof requests.$inferSelect
const IDS_PER_STATEMENT = rowsPerStatement(1, 10)
const RUNNING = ['queued', 'submitting', 'submitted', 'submissionUnknown', 'running'] as const

const newestDownloadId = sql`(SELECT ${downloads.id} FROM ${downloads} WHERE ${downloads.requestId} = ${requests.id} AND ${downloads.deletedAt} IS NULL ORDER BY ${downloads.createdAt} DESC LIMIT 1)`

const hasKeyedItem = sql`exists (
  select 1 from jf_media_items item
  where item.id = ${requests.itemId} and (
    (item.type = 'Movie' and exists (
      select 1 from jf_media_item_external_ids e
      where e.item_id = item.id and e.deleted_at is null and e.provider = 'tmdb-movie'
    ))
    or (item.type = 'Season' and exists (
      select 1 from jf_media_items series
      where series.id = item.parent_id and series.type = 'Series'
        and exists (
          select 1 from jf_media_item_external_ids e
          where e.item_id = series.id and e.deleted_at is null and e.provider = 'tmdb-tv'
        )
    ))
    or (item.type = 'MusicAlbum' and exists (
      select 1 from jf_media_item_external_ids e
      where e.item_id = item.id and e.deleted_at is null and e.provider = 'airmeta-album'
    ))
    or (item.type = 'Audio' and exists (
      select 1 from jf_media_item_external_ids e
      where e.item_id = item.id and e.deleted_at is null
        and (e.provider in ('airmeta-song', 'airmeta-standalone-song')
          or (e.provider like '%-track'
            and e.provider not like 'musicbrainz-%'
            and e.provider not like 'airmeta-%'))
    ))
    or (item.type in ('Book', 'AudioBook') and exists (
      select 1 from jf_media_item_external_ids e
      where e.item_id = item.id and e.deleted_at is null
        and e.provider in (
          'airmeta-book', 'airmeta-book-audiobook',
          'douban-book', 'douban-book-audiobook',
          'isbn', 'isbn-audiobook'
        )
    ))
  )
)`

export function createRequestRows(db: Db): RequestRows {
  const select = () =>
    db
      .select({
        request: requests,
        requesterName: user.name,
        download: {
          id: downloads.id,
          userId: downloads.userId,
          status: downloads.status,
          downloadedBytes: downloads.downloadedBytes,
          totalBytes: downloads.totalBytes,
          specJson: downloads.specJson,
          indexerId: downloads.indexerId,
          completedAt: downloads.completedAt,
        },
      })
      .from(requests)
      .innerJoin(user, eq(user.id, requests.requestedByUserId))
      .leftJoin(downloads, eq(downloads.id, newestDownloadId))

  async function get(id: string): Promise<RequestRow | null> {
    const rows = await select()
      .where(and(eq(requests.id, id), isNull(requests.deletedAt)))
      .limit(1)
    return rows[0] ? toRow(rows[0]) : null
  }

  async function chunked(ids: readonly string[], where: (chunk: string[]) => SQL | undefined): Promise<RequestRow[]> {
    const found: RequestRow[] = []
    const unique = [...new Set(ids)]
    for (let start = 0; start < unique.length; start += IDS_PER_STATEMENT) {
      const rows = await select().where(where(unique.slice(start, start + IDS_PER_STATEMENT)))
      found.push(...rows.map(toRow))
    }
    return found
  }

  const open = inArray(requests.status, ['pending', 'approved'])

  function whereFor(input: {
    requestedByUserId?: string
    status?: RequestStatus
    group?: RequestListGroup
    includeMetadataRefusals?: boolean
  }): SQL | undefined {
    const refusedBeforeDescribe = input.includeMetadataRefusals
      ? and(
          eq(requests.status, 'rejected'),
          isNull(requests.itemId),
          isNotNull(requests.workKey),
          isNotNull(requests.mediaKey),
          inArray(requests.fulfilmentMessage, REQUEST_METADATA_PROBLEMS),
        )
      : undefined
    const filters = [isNull(requests.deletedAt), or(hasKeyedItem, refusedBeforeDescribe)]
    if (input.requestedByUserId) filters.push(eq(requests.requestedByUserId, input.requestedByUserId))
    if (input.status) filters.push(eq(requests.status, input.status))
    if (input.group === 'active') filters.push(open)
    if (input.group === 'attention') {
      filters.push(
        eq(requests.status, 'approved'),
        or(
          and(isNull(downloads.id), isNotNull(requests.fulfilment)),
          inArray(downloads.status, ['failed', 'canceled']),
          eq(requests.fulfilmentMessage, 'filing-failed'),
        ) as SQL,
      )
    }
    return and(...filters)
  }

  async function ofWorks(
    works: { itemIds: readonly string[]; mediaKeys: readonly string[] },
    where: (work: SQL) => SQL | undefined,
  ): Promise<RequestRow[]> {
    const asked = await chunked(works.mediaKeys, (chunk) =>
      where(and(isNull(requests.itemId), inArray(requests.mediaKey, chunk)) as SQL),
    )
    const described = await chunked(works.itemIds, (chunk) => where(inArray(requests.itemId, chunk)))
    const seen = new Set(asked.map((row) => row.id))
    return [...asked, ...described.filter((row) => !seen.has(row.id))]
  }

  return {
    async create(input) {
      const rows = await db
        .insert(requests)
        .values({
          id: input.id,
          requestedByUserId: input.requestedByUserId,
          itemId: input.itemId ?? null,
          workKey: input.asked?.workKey ?? null,
          mediaKey: input.asked?.mediaKey ?? null,
          seasonNumber: input.asked?.seasonNumber ?? null,
          bookFormat: input.asked?.bookFormat ?? null,
          markOnDescribe: input.asked?.markOnDescribe ?? false,
          status: input.status,
          subscriptionId: input.subscriptionId,
          sourceTrackId: input.sourceTrackId,
          createdAt: input.createdAt,
          updatedAt: input.createdAt,
          nextSearchAt: input.status === 'approved' || input.asked ? input.createdAt : null,
        })
        .onConflictDoNothing()
        .returning({ id: requests.id })
      return rows[0] ? get(rows[0].id) : null
    },

    get,

    async findOpen(itemId) {
      const rows = await select()
        .where(and(eq(requests.itemId, itemId), open, isNull(requests.deletedAt)))
        .limit(1)
      return rows[0] ? toRow(rows[0]) : null
    },

    async findOpenAsked(workKey) {
      const rows = await select()
        .where(and(eq(requests.workKey, workKey), isNull(requests.itemId), open, isNull(requests.deletedAt)))
        .limit(1)
      return rows[0] ? toRow(rows[0]) : null
    },

    async describe(id, itemId, now, nextSearchAt) {
      const live = and(eq(requests.id, id), isNull(requests.itemId), isNull(requests.deletedAt), open)
      try {
        const rows = await db
          .update(requests)
          .set({ itemId, nextSearchAt, updatedAt: now })
          .where(live)
          .returning({ id: requests.id })
        return rows.length === 1 ? 'described' : 'gone'
      } catch (error) {
        if (!isUniqueViolation(error)) throw error
        return 'already-open'
      }
    },

    async completedForItem(itemId) {
      const album = db
        .select({ id: jfMediaItems.parentId })
        .from(jfMediaItems)
        .where(and(eq(jfMediaItems.id, itemId), eq(jfMediaItems.type, 'Audio')))
      const rows = await select().where(
        and(
          or(eq(requests.itemId, itemId), inArray(requests.itemId, album)),
          eq(requests.status, 'completed'),
          isNull(requests.deletedAt),
        ),
      )
      return rows.map(toRow)
    },

    async list(input) {
      const where = whereFor(input)
      const [rows, totals] = await Promise.all([
        select()
          .where(where)
          .orderBy(
            ...(input.status === 'completed'
              ? [desc(requests.updatedAt), desc(requests.id)]
              : [desc(requests.createdAt), desc(requests.id)]),
          )
          .limit(input.pageSize)
          .offset((input.page - 1) * input.pageSize),
        db
          .select({ value: count() })
          .from(requests)
          .leftJoin(downloads, eq(downloads.id, newestDownloadId))
          .where(where),
      ])
      return { items: rows.map(toRow), total: totals[0]?.value ?? 0 }
    },

    async counts(input: { requestedByUserId?: string }): Promise<RequestCounts> {
      const countFor = (filter: { status?: RequestStatus; group?: RequestListGroup }) =>
        db
          .select({ value: count() })
          .from(requests)
          .leftJoin(downloads, eq(downloads.id, newestDownloadId))
          .where(whereFor({ ...input, includeMetadataRefusals: true, ...filter }))
      const value = async (filter: { status?: RequestStatus; group?: RequestListGroup }) =>
        (await countFor(filter))[0]?.value ?? 0
      const [active, completed, rejected, pending, attention] = await Promise.all([
        value({ group: 'active' }),
        value({ status: 'completed' }),
        value({ status: 'rejected' }),
        value({ status: 'pending' }),
        value({ group: 'attention' }),
      ])
      return { active, completed, rejected, pending, attention }
    },

    async transition(id, from, patch, now, options) {
      const rows = await db
        .update(requests)
        .set({
          ...patch,
          ...(from === 'pending' && patch.status === 'approved' ? { nextSearchAt: now } : {}),
          updatedAt: now,
        })
        .where(
          and(
            eq(requests.id, id),
            eq(requests.status, from),
            isNull(requests.deletedAt),
            options?.onlyUndescribed ? isNull(requests.itemId) : undefined,
          ),
        )
        .returning({ id: requests.id })
      return rows[0] ? get(rows[0].id) : null
    },

    async setFulfilment(id, { fulfilmentDetail, ...patch }, now, expectedUpdatedAt) {
      await db
        .update(requests)
        .set({
          ...patch,
          fulfilmentFound: fulfilmentDetail?.found ?? null,
          fulfilmentRejectionsJson: fulfilmentDetail ? JSON.stringify(fulfilmentDetail.rejections) : null,
          updatedAt: now,
        })
        .where(
          and(
            eq(requests.id, id),
            isNull(requests.deletedAt),
            ne(requests.status, 'rejected'),
            expectedUpdatedAt === undefined ? undefined : eq(requests.updatedAt, expectedUpdatedAt),
          ),
        )
    },

    async resumeFulfilment(message, now, nextSearchAt) {
      const rows = await db
        .update(requests)
        .set({ fulfilment: null, fulfilmentMessage: null, nextSearchAt, updatedAt: now })
        .where(
          and(eq(requests.status, 'approved'), eq(requests.fulfilmentMessage, message), isNull(requests.deletedAt)),
        )
        .returning({ requestId: requests.id, sourceTrackId: requests.sourceTrackId })
      return rows.map((row) => ({ requestId: row.requestId, directSong: row.sourceTrackId !== null }))
    },

    async withdrawForSubscription(subscriptionId, now) {
      const rows = await db
        .update(requests)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(requests.subscriptionId, subscriptionId),
            isNull(requests.deletedAt),
            open,
            sql`NOT EXISTS (SELECT 1 FROM ${downloads} WHERE ${downloads.requestId} = ${requests.id} AND ${downloads.deletedAt} IS NULL AND ${inArray(downloads.status, RUNNING)})`,
          ),
        )
        .returning({ id: requests.id })
      return rows.map((row) => row.id)
    },

    async withdrawForMember(userId, now) {
      const rows = await db
        .update(requests)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(requests.requestedByUserId, userId), isNull(requests.deletedAt), open))
        .returning({ id: requests.id })
      return rows.map((row) => row.id)
    },

    async moveItem(fromItemId, toItemId, now) {
      await db
        .update(requests)
        .set({ sourceTrackId: toItemId, updatedAt: now })
        .where(eq(requests.sourceTrackId, fromItemId))
      const [held] = await db
        .select({ id: requests.id })
        .from(requests)
        .where(and(eq(requests.itemId, toItemId), isNull(requests.deletedAt), open))
        .limit(1)
      const withdrawn = held
        ? await db
            .update(requests)
            .set({ deletedAt: now, updatedAt: now })
            .where(and(eq(requests.itemId, fromItemId), isNull(requests.deletedAt), open))
            .returning({ id: requests.id })
        : []
      await db.update(requests).set({ itemId: toItemId, updatedAt: now }).where(eq(requests.itemId, fromItemId))
      return withdrawn.map((row) => row.id)
    },

    async adoptForSubscription(subscriptionId, requestIds, now) {
      for (let start = 0; start < requestIds.length; start += IDS_PER_STATEMENT) {
        await db
          .update(requests)
          .set({ subscriptionId, updatedAt: now })
          .where(
            and(
              inArray(requests.id, requestIds.slice(start, start + IDS_PER_STATEMENT)),
              isNull(requests.subscriptionId),
              isNull(requests.deletedAt),
            ),
          )
      }
    },

    async listOpenForSubscription(subscriptionId) {
      const rows = await select().where(
        and(eq(requests.subscriptionId, subscriptionId), isNull(requests.deletedAt), open),
      )
      return rows.map(toRow)
    },

    async moveForSubscription(fromSubscriptionId, toSubscriptionId, requestIds, now) {
      for (let start = 0; start < requestIds.length; start += IDS_PER_STATEMENT) {
        await db
          .update(requests)
          .set({ subscriptionId: toSubscriptionId, updatedAt: now })
          .where(
            and(
              inArray(requests.id, requestIds.slice(start, start + IDS_PER_STATEMENT)),
              eq(requests.subscriptionId, fromSubscriptionId),
              isNull(requests.deletedAt),
            ),
          )
      }
    },

    async listDue(now, limit) {
      const rows = await select()
        .where(
          and(
            isNull(requests.deletedAt),
            or(
              and(hasKeyedItem, inArray(requests.status, ['approved', 'completed'])),
              and(isNull(requests.itemId), open),
            ),
            isNotNull(requests.nextSearchAt),
            lte(requests.nextSearchAt, now),
          ),
        )
        .orderBy(asc(requests.nextSearchAt))
        .limit(limit)
      return rows.map(toRow)
    },

    async listForRequester(requestedByUserId, works, options = {}) {
      const found = await ofWorks(works, (work) =>
        and(
          eq(requests.requestedByUserId, requestedByUserId),
          work,
          options.includeWithdrawn ? undefined : isNull(requests.deletedAt),
        ),
      )
      return found.sort(newestFirst)
    },

    async listForItems(viewerUserId, works) {
      const found = await ofWorks(works, (work) =>
        and(work, isNull(requests.deletedAt), or(open, eq(requests.requestedByUserId, viewerUserId))),
      )
      const closed = (request: RequestRow) => (request.status === 'pending' || request.status === 'approved' ? 0 : 1)
      return found.sort((a, b) => closed(a) - closed(b) || newestFirst(a, b))
    },

    async listOpen() {
      const rows = await select().where(and(open, isNull(requests.deletedAt)))
      return rows.map(toRow)
    },

    async listByDownloads(downloadIds) {
      if (downloadIds.length === 0) return []
      const found: RequestRow[] = []
      const unique = [...new Set(downloadIds)]
      for (let start = 0; start < unique.length; start += IDS_PER_STATEMENT) {
        const rows = await select().where(
          and(
            isNull(requests.deletedAt),
            sql`${requests.id} IN (SELECT ${downloads.requestId} FROM ${downloads} WHERE ${inArray(downloads.id, unique.slice(start, start + IDS_PER_STATEMENT))})`,
          ),
        )
        found.push(...rows.map(toRow))
      }
      return found
    },

    async listWithdrawnStillFetched(limit) {
      const rows = await db
        .selectDistinct({ id: requests.id })
        .from(requests)
        .innerJoin(downloads, eq(downloads.requestId, requests.id))
        .where(and(isNotNull(requests.deletedAt), isNotNull(downloads.forUserId)))
        .limit(limit)
      return rows.map((row) => row.id)
    },

    async listMadeSince(requestedByUserId, since) {
      return db
        .select({ itemId: requests.itemId, workKey: requests.workKey, createdAt: requests.createdAt })
        .from(requests)
        .where(
          and(
            eq(requests.requestedByUserId, requestedByUserId),
            gte(requests.createdAt, since),
            ne(requests.status, 'rejected'),
            isNull(requests.deletedAt),
          ),
        )
    },

    async countMadeSinceByUser(since) {
      const rows = await db
        .select({ userId: requests.requestedByUserId, value: count() })
        .from(requests)
        .where(and(gte(requests.createdAt, since), isNull(requests.deletedAt)))
        .groupBy(requests.requestedByUserId)
      return new Map(rows.map((row) => [row.userId, row.value]))
    },

    async keptItems(itemIds) {
      const kept = new Set<string>()
      const size = rowsPerStatement(2, 10)
      for (let start = 0; start < itemIds.length; start += size) {
        const chunk = itemIds.slice(start, start + size)
        const named = await db
          .selectDistinct({ id: jfMediaItems.id, rootId: jfMediaItems.rootId })
          .from(requests)
          .innerJoin(jfMediaItems, eq(jfMediaItems.id, requests.itemId))
          .where(or(inArray(jfMediaItems.id, chunk), inArray(jfMediaItems.rootId, chunk)))
        for (const row of named) {
          if (chunk.includes(row.id)) kept.add(row.id)
          else if (row.rootId && chunk.includes(row.rootId)) kept.add(row.rootId)
        }
      }
      return kept
    },

    async withdraw(id, requestedByUserId, now, statuses = ['pending']) {
      const rows = await db
        .update(requests)
        .set({ deletedAt: now, updatedAt: now })
        .where(
          and(
            eq(requests.id, id),
            eq(requests.requestedByUserId, requestedByUserId),
            inArray(requests.status, [...statuses]),
            isNull(requests.deletedAt),
          ),
        )
        .returning({ id: requests.id })
      return rows.length === 1
    },
  }
}

function isUniqueViolation(error: unknown): boolean {
  for (let current: unknown = error; current instanceof Error; current = current.cause) {
    if (current.message.includes('UNIQUE constraint failed')) return true
  }
  return false
}

function newestFirst(a: RequestRow, b: RequestRow): number {
  return b.createdAt - a.createdAt || b.id.localeCompare(a.id)
}

function toRow(row: {
  request: RequestTableRow
  requesterName: string
  download: {
    id: string | null
    userId: string | null
    status: string | null
    downloadedBytes: number | null
    totalBytes: number | null
    specJson: string | null
    indexerId: string | null
    completedAt: number | null
  } | null
}): RequestRow {
  const { request, download } = row
  return {
    id: request.id,
    requestedByUserId: request.requestedByUserId,
    requesterName: row.requesterName,
    itemId: request.itemId,
    asked:
      request.workKey && request.mediaKey
        ? {
            workKey: request.workKey,
            mediaKey: request.mediaKey,
            seasonNumber: request.seasonNumber,
            bookFormat: request.bookFormat,
            markOnDescribe: request.markOnDescribe,
          }
        : null,
    status: request.status,
    rejectionReason: request.rejectionReason,
    download:
      download?.id && download.status && download.userId
        ? ({
            id: download.id,
            userId: download.userId,
            status: download.status as RequestDownloadRecord['status'],
            downloadedBytes: download.downloadedBytes ?? 0,
            totalBytes: download.totalBytes,
            title: readTitle(download.specJson),
            indexerId: download.indexerId,
            completedAt: download.completedAt,
          } satisfies RequestDownloadRecord)
        : null,
    subscriptionId: request.subscriptionId,
    ...(request.sourceTrackId ? { sourceTrackId: request.sourceTrackId } : {}),
    fulfilment: request.fulfilment,
    fulfilmentMessage: request.fulfilmentMessage,
    fulfilmentDetail:
      request.fulfilmentFound !== null
        ? {
            found: request.fulfilmentFound,
            rejections: readRejections(request.fulfilmentRejectionsJson),
          }
        : null,
    lastSearchedAt: request.lastSearchedAt,
    nextSearchAt: request.nextSearchAt,
    nextAirDate: request.nextAirDate,
    createdAt: request.createdAt,
    updatedAt: request.updatedAt,
  }
}

function readTitle(specJson: string | null): string | null {
  return readJson<{ title?: string }>(specJson, {}).title ?? null
}

function readRejections(json: string | null): RejectionReason[] {
  return readJson<RejectionReason[]>(json, [])
}

function readJson<T>(json: string | null, fallback: T): T {
  if (!json) return fallback
  try {
    return JSON.parse(json) as T
  } catch (error) {
    throw new Error('A stored request holds JSON that cannot be read.', { cause: error })
  }
}
