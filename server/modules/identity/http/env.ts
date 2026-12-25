import type { RouteEnv } from '@server/kernel/http'
import type { Events, LiveEventsGateway, SiteSettings } from '@server/modules/platform'
import type {
  Accounts,
  ApiKeysRepo,
  AppPasswordsRepo,
  AuthenticatedUser,
  Mailer,
  MembersRepo,
  UserInvitationsRepo,
  UserSettings,
} from '../ports'

export interface IdentityRouteDeps {
  accounts: Accounts
  apiKeysRepo: ApiKeysRepo
  appPasswordsRepo: AppPasswordsRepo
  membersRepo: MembersRepo
  invitationsRepo: UserInvitationsRepo
  userSettings: UserSettings
  siteSettings: SiteSettings
  mailer: Mailer | undefined
  events: Events
  liveEvents?: LiveEventsGateway
  defer?: (work: () => Promise<void>) => void
}

export type IdentityEnv = RouteEnv<
  IdentityRouteDeps,
  { user: AuthenticatedUser; sessionId: string; authMethod: 'session' | 'api_key' }
>
