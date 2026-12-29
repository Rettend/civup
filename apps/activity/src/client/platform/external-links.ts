import { desktopPlatform, isDesktop } from './desktop-platform'
import { getClientSurface } from './runtime'

export async function openExternalLink(url: string): Promise<boolean> {
  if (isDesktop()) {
    try {
      await desktopPlatform.openExternal(url)
      return true
    } catch (error) {
      console.error('Could not open external link', error)
      return false
    }
  }
  if (getClientSurface() === 'web') {
    window.open(url, '_blank', 'noopener')
    return true
  }

  try {
    const { getDiscordSdk } = await import('../discord')
    const response = await getDiscordSdk().commands.openExternalLink({ url })
    if (response?.opened === true) return true
  } catch {}
  return false
}
