import type { ActivityLaunchSelection, ActivityLaunchSnapshot } from '../stores'
import type { ActivityIdentity } from '@civup/utils'
import { ApiError } from '@civup/utils'
import { configureClientPlatform } from './runtime'

export type BrowserSessionContext =
  | {
      status: 'available'
      sessionId: string
      matchId: string | null
      phase: 'open' | 'draft' | 'swap' | 'active' | 'reported'
      selection: ActivityLaunchSelection
    }
  | {
      status: 'ended'
      sessionId: string
      matchId: string | null
      phase: 'cancelled'
    }

export interface BrowserChannelContext {
  status: 'available'
  channelId: string
  snapshot: ActivityLaunchSnapshot
}

interface BrowserBootstrapResponse<T> {
  identity: ActivityIdentity
  context: T
}

export class BrowserLaunchValidationError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message)
    this.name = 'BrowserLaunchValidationError'
  }
}

export class BrowserSignInRequiredError extends Error {
  readonly signInUrl = browserLobbySignInUrl()
  constructor() {
    super('Sign in with Discord to open this match.')
    this.name = 'BrowserSignInRequiredError'
  }
}

export function browserSignInUrl(prompt: 'none' | 'consent' = 'consent'): string {
  const redirectTo = `${window.location.pathname}${window.location.search}${window.location.hash}`
  return `/api/account/discord?${new URLSearchParams({ redirectTo, prompt })}`
}

/** Discord sign-in run by the Activity worker for browser lobby links; it returns to the current /web/ page. */
export function browserLobbySignInUrl(): string {
  const returnTo = `${window.location.pathname}${window.location.search}${window.location.hash}`
  return `/api/auth/discord?${new URLSearchParams({ returnTo: returnTo.startsWith('/web/') ? returnTo : '/web/' })}`
}

export async function restoreBrowserAccount(): Promise<unknown> {
  configureClientPlatform('web', 'cookie')
  const response = await fetch('/api/account/session', {
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  })
  if (!response.ok) throw new ApiError('Could not load your account.', response.status)
  return response.json()
}

export async function bootstrapBrowserSession(
  sessionId: string,
): Promise<BrowserBootstrapResponse<BrowserSessionContext>> {
  return browserBootstrap(`/api/browser/session/${encodeURIComponent(sessionId)}`)
}

export async function bootstrapBrowserChannel(
  channelId: string,
): Promise<BrowserBootstrapResponse<BrowserChannelContext>> {
  return browserBootstrap(`/api/browser/channel/${encodeURIComponent(channelId)}`)
}

async function browserBootstrap<T>(url: string): Promise<BrowserBootstrapResponse<T>> {
  configureClientPlatform('web', 'cookie')
  const response = await fetch(url, { headers: { Accept: 'application/json' } })
  if (response.status === 401) throw new BrowserSignInRequiredError()
  const payload = (await response.json().catch(() => null)) as
    | (BrowserBootstrapResponse<T> & { error?: unknown })
    | null
  if (!response.ok || !payload) {
    const message = typeof payload?.error === 'string' && payload.error.trim().length > 0 ? payload.error : null
    if (message && isBrowserLaunchValidation(response.status, message))
      throw new BrowserLaunchValidationError(message, response.status)
    throw new ApiError(
      message ?? `Browser context failed (${response.status})`,
      response.status,
      payload,
      response.headers,
    )
  }
  return payload
}

function isBrowserLaunchValidation(status: number, message: string): boolean {
  // These are deliberate responses from the browser/session endpoints, not
  // arbitrary exception text. Access settings use 503 rather than 4xx.
  if (status === 403) {
    return (
      message === 'This lobby is closed.' ||
      message === 'This lobby is private.' ||
      message === 'This lobby belongs to another Discord server.' ||
      message === 'Session is not in the configured Discord server' ||
      message === 'This activity is only available in the configured Discord server'
    )
  }
  if (status === 404) return message === 'Session not found' || message === 'Session is unavailable'
  if (status === 503) {
    return (
      message === 'Playing in a web browser is turned off on this server.' ||
      message === 'Playing in a web browser is not set up on this server.' ||
      message === 'Browser access is disabled' ||
      message === 'Browser access is not configured' ||
      message === 'Could not load the lobby. Try again shortly.'
    )
  }
  return false
}
