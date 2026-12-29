import type { SessionSummary } from './index.ts'

export type VoiceRoomKey = 'all' | 'team:0' | 'team:1'
export type VoiceVenue =
  | { kind: 'disabled' }
  | { kind: 'native' }
  | { kind: 'external'; rooms: { key: VoiceRoomKey; url: string }[] }

export interface VoicePlacement {
  epoch: string
  roomsByPlayerId: Record<string, VoiceRoomKey>
}

/** Safe for the selected-session socket and browser; never contains SDK lobby IDs. */
export interface VoiceSessionView {
  sessionId: string
  revision: number
  phase: SessionSummary['phase']
  venue: VoiceVenue
  roomKeys: VoiceRoomKey[]
  canManage: boolean
  canJoin: boolean
  removed: boolean
  cleanupPending: boolean
  placement: VoicePlacement | null
}

export interface VoiceIdentity {
  accountId: string
  playerId: string
  discordId: string
}

/** Native bearer transport only. Membership is permission, not actual call presence. */
export interface VoiceSessionDescriptor extends VoiceSessionView {
  identity: VoiceIdentity
  admissionGeneration: string
  admissionAttemptId: string | null
  admission: 'none' | 'pending' | 'admitted' | 'denied'
  rooms: { key: VoiceRoomKey; lobbyId: string }[]
  members: {
    playerId: string
    discordId: string
    displayName: string
    avatarUrl: string | null
    role: 'player' | 'spectator'
    assignedTeam: number | null
  }[]
}

export interface DiscordSdkConfig {
  enabled: boolean
  applicationId: string | null
  identity: VoiceIdentity
  scopes: string[]
  redirectUri: string
}

/** Never expose through a generic WebView HTTP command or persist in application tables. */
export interface DiscordSdkTokens extends VoiceIdentity {
  applicationId: string
  accessToken: string
  refreshToken: string
  tokenType: 'Bearer'
  expiresIn: number
  scopes: string[]
}

export type VoiceErrorCode =
  | 'sign_in_required'
  | 'voice_unavailable'
  | 'invalid_voice_request'
  | 'voice_forbidden'
  | 'voice_removed'
  | 'voice_closed'
  | 'voice_changed'
  | 'voice_pending'
  | 'voice_rate_limited'
  | 'sdk_account_mismatch'
  | 'sdk_authorization_required'

export interface VoiceErrorResponse {
  error: string
  code: VoiceErrorCode
}

export interface VoiceServerMessage {
  type: 'voice-state'
  voice: VoiceSessionView
}
export interface VoiceVenueInput {
  requestId: string
  expectedRevision: number
  venue: VoiceVenue
}
export interface VoiceModerationInput {
  requestId: string
  targetPlayerId: string
  reason: string
}
export interface VoiceAdmissionInput {
  requestId: string
  attemptId: string
  expectedGeneration: string
}
export interface VoiceAdmissionCancelInput {
  attemptId: string
  expectedGeneration: string
}
