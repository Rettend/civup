import type { BrowserSessionContext } from './browser-platform'
import { ApiError } from '@civup/utils'
import { activityApiGet } from '../lib/activity-request'
import { bootstrapBrowserSession, BrowserSignInRequiredError } from './browser-platform'
import { isDesktop } from './desktop-platform'

/** Resolve persisted match/legacy IDs without treating the native root DTO as a browser envelope. */
export async function resolveSessionId(id: string): Promise<string> {
  try {
    const context = isDesktop()
      ? await activityApiGet<BrowserSessionContext>(`/api/activity/session/${encodeURIComponent(id)}`)
      : (await bootstrapBrowserSession(id)).context
    return context.sessionId
  } catch (error) {
    // Keep the controller's existing auth-expiry cleanup when using browser bootstrap.
    if (error instanceof BrowserSignInRequiredError) throw new ApiError(error.message, 401)
    throw error
  }
}
