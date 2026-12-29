import type { AuthTransport, ClientSurface } from './types'

let surface: ClientSurface = 'discord-embedded'
let authTransport: AuthTransport = 'token'
let configured = false

export function configureClientPlatform(nextSurface: ClientSurface, nextAuthTransport: AuthTransport): void {
  surface = nextSurface
  authTransport = nextAuthTransport
  configured = true
}

/** Unlike the legacy defaults, this reflects an explicitly established bootstrap surface. */
export function getConfiguredClientSurface(): ClientSurface | null {
  return configured ? surface : null
}

export function getClientSurface(): ClientSurface {
  return surface
}

export function getAuthTransport(): AuthTransport {
  return authTransport
}
