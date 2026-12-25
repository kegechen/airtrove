import type { AppConfig } from '@server/config'
import type { createDb } from '@server/db/client'
import type { LiveEventsGateway } from '@server/modules/platform'
import type { Identity } from './index'
import type { Mailer } from './ports'
import { createAccounts } from './repos/accounts'
import { createApiKeysRepo } from './repos/api-keys'
import { createAppPasswordsRepo } from './repos/app-passwords'
import { createUserInvitationsRepo } from './repos/invitations'
import { createMembersRepo } from './repos/members'
import { createUserSettingsRepo } from './repos/user-settings'
import { createUserSettings } from './usecases/user-settings'

export { createUserSettingsRepo } from './repos/user-settings'

export function createIdentity(
  db: ReturnType<typeof createDb>,
  config: AppConfig,
  mailer: Mailer | undefined,
  live?: LiveEventsGateway,
): Identity {
  const userSettings = createUserSettings(createUserSettingsRepo(db))
  return {
    accounts: createAccounts(db, config, mailer, userSettings, live),
    apiKeysRepo: createApiKeysRepo(db),
    membersRepo: createMembersRepo(db),
    invitationsRepo: createUserInvitationsRepo(db),
    appPasswordsRepo: createAppPasswordsRepo(db),
    userSettings,
    mailer,
  }
}
export { createCloudflareMailer } from './gateways/mailer'
