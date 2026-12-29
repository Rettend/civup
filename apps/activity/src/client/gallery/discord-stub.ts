// Replaces discord.ts in gallery builds so browser tests can open the real Activity without Discord.
import type { CommandResponse } from '@discord/embedded-app-sdk'
import { cacheActivitySessionToken } from '../lib/activity-session'

export type Auth = CommandResponse<'authenticate'>

declare global {
  interface Window {
    /** The synthetic Discord user and channel a browser test launches the Activity as. */
    galleryDiscord?: { userId: string; displayName: string; channelId: string }
  }
}

const launch = () =>
  window.galleryDiscord ?? { userId: 'gallery-user', displayName: 'Gallery', channelId: 'gallery-channel' }

const discordSdk = {
  get channelId() {
    return launch().channelId
  },
  guildId: 'gallery-guild',
  instanceId: 'gallery-instance',
  commands: {
    userSettingsGetLocale: async () => ({ locale: 'en-US' }),
    openExternalLink: async (_args: { url: string }) => ({ opened: false }),
  },
}

export const getDiscordSdk = () => discordSdk

export async function setupDiscordSdk(): Promise<Auth> {
  const { userId, displayName } = launch()
  cacheActivitySessionToken('gallery-activity-session', 3600)
  return {
    access_token: 'gallery-access-token',
    user: {
      id: userId,
      username: displayName,
      global_name: displayName,
      avatar: null,
      discriminator: '0',
      public_flags: 0,
    },
    scopes: ['identify'],
    expires: new Date(Date.now() + 3_600_000).toISOString(),
    application: { id: 'gallery-application', name: 'Gallery', description: '', icon: null, rpc_origins: [] },
  } as unknown as Auth
}

export const refreshDiscordSession = setupDiscordSdk
