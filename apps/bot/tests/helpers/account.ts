import type { Adapter } from '@rttnd/gau'

export const SESSION_COOKIE_NAME = '__Host-gau-session'

export async function createDiscordUser(adapter: Adapter, discordId: string, name: string) {
  const user = await adapter.createUserWithAccount({
    user: { id: crypto.randomUUID(), name },
    account: { provider: 'discord', providerAccountId: discordId },
    claimEmail: null,
  })
  if (user === 'conflict') throw new Error('Discord account already exists')
  return user
}
