import type { ActivityIdentity } from '@civup/utils'
import { buildDiscordAvatarUrl } from '@civup/utils'
import { setPlatformLanguage } from '../client/preferences'
import { configureActivitySessionRenewal } from '../lib/activity-request'
import { loadChunk } from '../lib/load-chunk'
import { installStartupDiagnostics, startupStage } from '../lib/startup-diagnostics'
import { configureClientPlatform } from './runtime'

export async function bootstrapDiscordPlatform(): Promise<{
  identity: ActivityIdentity
  channelId: string | null
}> {
  configureClientPlatform('discord-embedded', 'token')
  installStartupDiagnostics()
  const { getDiscordSdk, setupDiscordSdk, refreshDiscordSession } = await startupStage('Discord SDK import', () =>
    loadChunk(() => import('../discord')),
  )
  configureActivitySessionRenewal(refreshDiscordSession)
  const auth = await setupDiscordSdk()
  const discordSdk = getDiscordSdk()
  void discordSdk.commands
    .userSettingsGetLocale()
    .then(result => setPlatformLanguage(result.locale))
    .catch(error => console.error('Discord locale unavailable', error))
  return {
    identity: {
      userId: auth.user.id,
      displayName: auth.user.global_name ?? auth.user.username ?? null,
      avatarUrl: buildDiscordAvatarUrl(auth.user.id, auth.user.avatar),
    },
    channelId: discordSdk.channelId,
  }
}
