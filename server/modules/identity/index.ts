import type {
  Accounts,
  ApiKeysRepo,
  AppPasswordsRepo,
  Mailer,
  MembersRepo,
  UserInvitationsRepo,
  UserSettings,
} from './ports'

export { hashSecret } from './domain/credentials'
export { accountRoutes } from './http/account'
export { apiKeyRoutes } from './http/api-keys'
export { appPasswordRoutes } from './http/app-passwords'
export { authRoutes } from './http/auth'
export { invitationRoutes } from './http/invitations'
export { memberRemovalRoutes } from './http/members'
export { requireAuthMiddleware, requireSessionMiddleware } from './http/middleware'
export { identityOpenApiPaths, identityOpenApiSchemas } from './http/openapi'
export type {
  AppTokenRecord,
  AuthenticatedUser,
  Mailer,
  MediaServerUser,
  MemberRecord,
  UserInvitationRecord,
  UserSettings,
} from './ports'
export { resolveAppPasswordSession, signInWithAppPassword, signOutAppPasswordSession } from './usecases/app-passwords'
export type { CreatedInvitation, InvitationDeps, OpenInvitation } from './usecases/invitations'
export {
  acceptInvitation,
  INVITATION_PATH,
  INVITATION_SECONDS,
  InvitationUnusableError,
  inviteMember,
  MemberAlreadyExistsError,
  readInvitation,
  revokeInvitation,
} from './usecases/invitations'
export {
  changeMemberRole,
  countedMembers,
  MemberSelfChangeError,
  memberPurged,
  memberRemoved,
  purgeRemovedMembers,
} from './usecases/members'

export interface Identity {
  accounts: Accounts
  apiKeysRepo: ApiKeysRepo
  membersRepo: MembersRepo
  invitationsRepo: UserInvitationsRepo
  appPasswordsRepo: AppPasswordsRepo
  userSettings: UserSettings
  mailer: Mailer | undefined
}
