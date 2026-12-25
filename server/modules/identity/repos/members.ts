import type { createDb } from '@server/db/client'
import { apiKeys, appPasswordSessions, appPasswords, session, user, userInvitations } from '@server/db/schema'
import { and, asc, eq, gt, inArray, isNotNull, isNull, lt, max, sql } from 'drizzle-orm'
import type { MemberDeviceRecord, MemberRecord, MembersRepo, UserInvitationRecord } from '../ports'

type Db = ReturnType<typeof createDb>

export function createMembersRepo(db: Db): MembersRepo {
  const lastSession = db
    .select({ userId: session.userId, at: max(session.updatedAt).as('session_at') })
    .from(session)
    .groupBy(session.userId)
    .as('last_session')
  const lastApp = db
    .select({ userId: appPasswords.userId, at: max(appPasswords.lastUsedAt).as('app_at') })
    .from(appPasswords)
    .groupBy(appPasswords.userId)
    .as('last_app')
  const liveInvitation = db
    .select({
      id: userInvitations.id,
      userId: userInvitations.userId,
      expiresAt: userInvitations.expiresAt,
      createdAt: userInvitations.createdAt,
    })
    .from(userInvitations)
    .where(
      and(isNull(userInvitations.deletedAt), isNull(userInvitations.acceptedAt), isNull(userInvitations.revokedAt)),
    )
    .as('live_invitation')

  const select = () =>
    db
      .select({
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        mustChangePassword: user.mustChangePassword,
        createdAt: user.createdAt,
        sessionAt: lastSession.at,
        appAt: lastApp.at,
        invitationId: liveInvitation.id,
        invitationExpiresAt: liveInvitation.expiresAt,
        invitationCreatedAt: liveInvitation.createdAt,
      })
      .from(user)
      .leftJoin(lastSession, eq(lastSession.userId, user.id))
      .leftJoin(lastApp, eq(lastApp.userId, user.id))
      .leftJoin(liveInvitation, eq(liveInvitation.userId, user.id))

  const selectOne = (match: ReturnType<typeof eq>) =>
    select()
      .where(and(match, isNull(user.removedAt)))
      .limit(1)

  return {
    async list() {
      const rows = await select()
        .where(isNull(user.removedAt))
        .orderBy(sql`${user.role} = 'admin' DESC`, asc(user.createdAt), asc(user.id))
      return rows.map(toRecord)
    },

    async get(userId) {
      const rows = await selectOne(eq(user.id, userId))
      return rows[0] ? toRecord(rows[0]) : null
    },

    async findByEmail(email) {
      const rows = await selectOne(eq(user.email, email))
      return rows[0] ? toRecord(rows[0]) : null
    },

    async setRole(userId, role, now) {
      const rows = await db
        .update(user)
        .set({ role, updatedAt: new Date(now) })
        .where(and(eq(user.id, userId), isNull(user.removedAt)))
        .returning({ id: user.id })
      return rows.length === 1
    },

    async remove(userId, now) {
      const rows = await db
        .update(user)
        .set({ disabled: true, banReason: 'removed', removedAt: new Date(now), updatedAt: new Date(now) })
        .where(and(eq(user.id, userId), isNull(user.removedAt)))
        .returning({ id: user.id })
      if (rows.length !== 1) return false
      await db.delete(session).where(eq(session.userId, userId))
      const passwords = db.select({ id: appPasswords.id }).from(appPasswords).where(eq(appPasswords.userId, userId))
      await db
        .update(appPasswordSessions)
        .set({ revokedAt: now, updatedAt: now })
        .where(and(inArray(appPasswordSessions.appPasswordId, passwords), isNull(appPasswordSessions.revokedAt)))
      await db
        .update(apiKeys)
        .set({ deletedAt: now, updatedAt: now })
        .where(and(eq(apiKeys.userId, userId), isNull(apiKeys.deletedAt)))
      return true
    },

    async purgeRemoved(before) {
      const due = await db
        .select({ id: user.id })
        .from(user)
        .where(and(isNotNull(user.removedAt), lt(user.removedAt, new Date(before))))
      if (!due.length) return []
      const ids = due.map((row) => row.id)
      await db.delete(user).where(inArray(user.id, ids))
      return ids
    },

    async listDevices(userId) {
      const now = new Date()
      const [browsers, apps] = await Promise.all([
        db
          .select({ userAgent: session.userAgent, at: session.updatedAt })
          .from(session)
          .where(and(eq(session.userId, userId), gt(session.expiresAt, now))),
        db
          .select({ clientJson: appPasswordSessions.clientJson, at: appPasswordSessions.updatedAt })
          .from(appPasswordSessions)
          .innerJoin(appPasswords, eq(appPasswords.id, appPasswordSessions.appPasswordId))
          .where(
            and(
              eq(appPasswords.userId, userId),
              isNull(appPasswords.deletedAt),
              isNull(appPasswordSessions.revokedAt),
              isNull(appPasswordSessions.deletedAt),
            ),
          ),
      ])
      const devices: MemberDeviceRecord[] = [
        ...browsers.map((row) => ({
          kind: 'browser' as const,
          userAgent: row.userAgent,
          lastSeenAt: row.at.getTime(),
        })),
        ...apps.map((row) => {
          const client = parseClient(row.clientJson)
          return { kind: 'app' as const, client: client.client, device: client.device, lastSeenAt: row.at }
        }),
      ]
      return devices.sort((a, b) => b.lastSeenAt - a.lastSeenAt)
    },
  }
}

function toRecord(row: {
  id: string
  name: string
  email: string | null
  role: string | null
  mustChangePassword: boolean
  createdAt: Date
  sessionAt: Date | number | null
  appAt: number | null
  invitationId: string | null
  invitationExpiresAt: Date | null
  invitationCreatedAt: Date | null
}): MemberRecord {
  const sessionAt = row.sessionAt === null ? null : new Date(row.sessionAt).getTime()
  const lastActiveAt = Math.max(sessionAt ?? 0, row.appAt ?? 0)
  return {
    id: row.id,
    name: row.name,
    email: row.email ?? '',
    role: row.role === 'admin' ? 'admin' : 'user',
    mustChangePassword: row.mustChangePassword,
    createdAt: row.createdAt.getTime(),
    lastActiveAt: lastActiveAt || null,
    invitation: toInvitation(row),
  }
}

function toInvitation(row: {
  invitationId: string | null
  invitationExpiresAt: Date | null
  invitationCreatedAt: Date | null
}): UserInvitationRecord | null {
  if (!row.invitationId || !row.invitationExpiresAt || !row.invitationCreatedAt) return null
  return {
    id: row.invitationId,
    userId: '',
    expiresAt: row.invitationExpiresAt.getTime(),
    createdAt: row.invitationCreatedAt.getTime(),
  }
}

function parseClient(json: string): { client: string; device: string } {
  try {
    const value = JSON.parse(json) as { client?: unknown; device?: unknown }
    return {
      client: typeof value.client === 'string' ? value.client : 'Jellyfin',
      device: typeof value.device === 'string' ? value.device : '',
    }
  } catch {
    return { client: 'Jellyfin', device: '' }
  }
}
