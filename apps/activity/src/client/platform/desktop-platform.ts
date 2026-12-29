import type { AccountUser } from '../client/account'
import type { BrowserChannelContext, BrowserSessionContext } from './browser-platform'
import type { ActivityIdentity } from '@civup/utils'
import { invoke, isTauri } from '@tauri-apps/api/core'
import { getCurrentWindow } from '@tauri-apps/api/window'
import { locale as osLocale } from '@tauri-apps/plugin-os'
import { ApiError } from '@civup/utils'
import { nativeApiRequest } from './native-transport'
import { configureClientPlatform, getConfiguredClientSurface } from './runtime'

export const isDesktop = () => import.meta.env.VITE_CLIENT_SURFACE === 'desktop' && isTauri()
let initialEmbedded =
  typeof window === 'undefined' ? undefined : new URLSearchParams(window.location.search).has('frame_id')
export function isEmbedded(): boolean {
  if (isDesktop()) return false
  const established = getConfiguredClientSurface()
  if (established) return established === 'discord-embedded'
  // Router navigation may remove the launch query before bootstrap completes.
  if (initialEmbedded === undefined && typeof window !== 'undefined')
    initialEmbedded = new URLSearchParams(window.location.search).has('frame_id')
  return initialEmbedded ?? false
}

export interface LocalInventory {
  saveFolder: string | null
  gameFolder: string | null
  saves: { name: string; bytes: number; modifiedAt: number }[]
  truncated: boolean
}

export const desktopPlatform = {
  locale: () => osLocale(),
  inventory: () => invoke<LocalInventory>('local_inventory'),
  chooseSaveFolder: () => invoke<boolean>('choose_save_folder'),
  openExternal: (url: string) => invoke<void>('open_external', { url }),
  minimize: () => getCurrentWindow().minimize(),
  maximize: () => getCurrentWindow().toggleMaximize(),
  close: () => getCurrentWindow().close(),
  currentLinks: () => invoke<string[]>('current_match_links'),
  setLocale: (locale: string) => invoke<void>('native_set_locale', { locale }),
}

export class DesktopSignInRequiredError extends Error {
  constructor(public readonly configured: boolean) {
    super(configured ? 'Sign in with Discord to open this match.' : 'Match access is not configured for this build.')
    this.name = 'DesktopSignInRequiredError'
  }
}
async function desktopBootstrap<T>(
  path: string,
): Promise<{ identity: ActivityIdentity; context: T; configured: true }> {
  configureClientPlatform('desktop', 'native')
  const session = await invoke<{ user: AccountUser | null; configured: boolean }>('account_session')
  if (!session.user || !session.configured) throw new DesktopSignInRequiredError(session.configured)
  let context: T
  try {
    context = await nativeApiRequest<T>(path)
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) throw new DesktopSignInRequiredError(true)
    throw error
  }
  return {
    identity: {
      userId: session.user.playerId,
      displayName: session.user.displayName,
      avatarUrl: session.user.avatarUrl,
      guildId: null,
      guildPermissions: null,
    },
    context,
    configured: true,
  }
}
export function bootstrapDesktopSession(sessionId: string) {
  return desktopBootstrap<BrowserSessionContext>(`/api/activity/session/${encodeURIComponent(sessionId)}`)
}
export function bootstrapDesktopChannel(channelId: string) {
  return desktopBootstrap<BrowserChannelContext>(`/api/activity/channel/${encodeURIComponent(channelId)}`)
}
