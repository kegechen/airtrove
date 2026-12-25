import type { PageOf, PageWindow } from '@server/kernel/domain/page-window'
import type { UserSettingKey, UserSettingValues } from '@shared/settings'
import type { ApiKeyScope, AppPasswordKind } from '@shared/types/identity'

export interface AuthenticatedUser {
  id: string
  name: string
  email: string | null
  image: string | null
  role: 'admin' | 'user'
  mustChangePassword: boolean
}

export interface LocalSession {
  id: string
  expiresAt: string
  user: AuthenticatedUser
}

export interface NewAccount {
  name: string
  email: string
  password: string
}

export interface Accounts {
  handle(request: Request): Promise<Response>
  getSession(headers: Headers): Promise<LocalSession | null>
  setupRequired(): Promise<boolean>
  createFirstAdministrator(account: NewAccount, headers: Headers): Promise<Headers | null>
  createMember(account: NewAccount): Promise<string>
  signIn(email: string, password: string, headers: Headers): Promise<Headers | null>
  replacePassword(userId: string, password: string): Promise<boolean>
  readonly passwordResetByEmail: boolean
}

export interface Mailer {
  send(message: { to: string; subject: string; text: string }): Promise<void>
}

export interface MemberRecord {
  id: string
  name: string
  email: string
  role: 'admin' | 'user'
  mustChangePassword: boolean
  createdAt: number
  lastActiveAt: number | null
  invitation: UserInvitationRecord | null
}

export type MemberDeviceRecord =
  | { kind: 'browser'; userAgent: string | null; lastSeenAt: number }
  | { kind: 'app'; client: string; device: string; lastSeenAt: number }

export interface MembersRepo {
  list(): Promise<MemberRecord[]>
  get(userId: string): Promise<MemberRecord | null>
  findByEmail(email: string): Promise<MemberRecord | null>
  setRole(userId: string, role: 'admin' | 'user', now: number): Promise<boolean>
  remove(userId: string, now: number): Promise<boolean>
  purgeRemoved(before: number): Promise<string[]>
  listDevices(userId: string): Promise<MemberDeviceRecord[]>
}

export interface UserInvitationRecord {
  id: string
  userId: string
  expiresAt: number
  createdAt: number
}

export interface UserInvitationsRepo {
  create(input: { id: string; userId: string; tokenHash: string; expiresAt: number }, now: number): Promise<void>
  get(id: string): Promise<UserInvitationRecord | null>
  findLiveByTokenHash(tokenHash: string): Promise<UserInvitationRecord | null>
  findLiveForUser(userId: string): Promise<UserInvitationRecord | null>
  accept(id: string, now: number): Promise<boolean>
  revoke(id: string, now: number): Promise<boolean>
}

export interface MediaServerUser {
  id: string
  name: string
  role: 'admin' | 'user'
}

export interface AppPasswordRecord {
  id: string
  userId: string
  name: string
  lastUsedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface AppPasswordClient {
  client: string | null
  device: string | null
  deviceId: string | null
  version: string | null
}

export interface AppTokenRecord {
  id: string
  userId: string
  secretHash: string
  createdAt: number
}

export interface AppPasswordsRepo {
  create(record: AppPasswordRecord, secretHash: string): Promise<void>
  listForUser(userId: string, window: PageWindow): Promise<PageOf<AppPasswordRecord>>
  getForUser(userId: string, id: string): Promise<AppPasswordRecord | null>
  delete(userId: string, id: string, now: number): Promise<boolean>
  findBySecret(secretHash: string): Promise<{ password: AppPasswordRecord; user: MediaServerUser } | null>
  createSession(input: {
    id: string
    appPasswordId: string
    tokenHash: string
    client: AppPasswordClient
    now: number
  }): Promise<void>
  findSessionUser(tokenHash: string): Promise<MediaServerUser | null>
  revokeSession(tokenHash: string, now: number): Promise<void>
  getUser(userId: string): Promise<MediaServerUser | null>
  listUsers(): Promise<MediaServerUser[]>
  getToken(kind: AppPasswordKind, userId: string): Promise<AppTokenRecord | null>
  ensureToken(kind: AppPasswordKind, record: AppTokenRecord): Promise<AppTokenRecord>
  replaceToken(kind: AppPasswordKind, record: AppTokenRecord): Promise<void>
  rehashToken(id: string, secretHash: string, now: number): Promise<void>
  findTokenUser(kind: AppPasswordKind, secretHash: string): Promise<string | null>
}

export interface ApiKeyRecord {
  id: string
  userId: string
  name: string
  prefix: string
  scope: ApiKeyScope
  expiresAt: number | null
  lastUsedAt: number | null
  createdAt: number
  updatedAt: number
}

export interface ApiKeysRepo {
  create(record: ApiKeyRecord, secretHash: string): Promise<void>
  listForUser(userId: string, window: PageWindow): Promise<PageOf<ApiKeyRecord>>
  getForUser(userId: string, id: string): Promise<ApiKeyRecord | null>
  delete(userId: string, id: string, now: number): Promise<boolean>
  findBySecret(secretHash: string): Promise<{ apiKey: ApiKeyRecord; user: AuthenticatedUser } | null>
  touchLastUsed(id: string, now: number): Promise<void>
}

export interface UserSettingsRepo {
  get(userId: string, key: UserSettingKey): Promise<string | null>
  list(key: UserSettingKey): Promise<Array<{ userId: string; value: string }>>
  put(userId: string, key: UserSettingKey, value: string, now: number): Promise<void>
  delete(userId: string, key: UserSettingKey, now: number): Promise<void>
}

export interface UserSettings {
  get<K extends UserSettingKey>(userId: string, key: K): Promise<UserSettingValues[K] | null>
  list<K extends UserSettingKey>(key: K): Promise<Map<string, UserSettingValues[K]>>
  set<K extends UserSettingKey>(userId: string, key: K, value: UserSettingValues[K] | null, now: number): Promise<void>
}
