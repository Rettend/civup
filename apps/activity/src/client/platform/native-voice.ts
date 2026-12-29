import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export interface DiscordSettings {
  inputDeviceId: string | null
  outputDeviceId: string | null
  inputVolume: number
  outputVolume: number
  noiseSuppression: boolean
  echoCancellation: boolean
  automaticGainControl: boolean
  audioMode: 'vad' | 'ptt'
  pttKey: number
  pttReleaseDelay: number
  vadAutomatic: boolean
  vadThreshold: number
}
export interface DiscordRosterMember {
  playerId: string
  displayName: string
  avatarUrl: string | null
  role: 'player' | 'spectator'
}
export interface DiscordMember extends DiscordRosterMember {
  memberId: string
  selfMuted: boolean | null
  selfDeafened: boolean | null
  speaking: boolean | null
  locallyMuted: boolean
  volume: number
}
export type DiscordRelationshipOperation =
  | 'accept'
  | 'reject'
  | 'cancel'
  | 'block'
  | 'unblock'
  | 'remove'
  | 'invite'
  | 'joinRequest'
export interface DiscordRelationship {
  relationshipId: string
  displayName: string
  username: string
  avatarUrl: string | null
  kind: 'friend' | 'incoming' | 'outgoing' | 'blocked'
  online: boolean
  playing: boolean
  operations: DiscordRelationshipOperation[]
}
export interface DiscordInvite {
  inviteId: string
  displayName: string
  kind: 'join' | 'joinRequest'
  operations: 'accept'[]
}
export interface DiscordActionReceipt {
  voiceIntentTicket: string
  revision: number
}
export type DiscordSocialAction =
  | { type: 'relationship'; relationshipId: string; operation: DiscordRelationshipOperation }
  | { type: 'friendRequest'; username: string }
  | { type: 'invite'; inviteId: string; operation: 'accept' }
  | { type: 'privacy'; visible: boolean }
export type DiscordAction =
  | DiscordSocialAction
  | { type: 'enable' }
  | { type: 'disconnect' }
  | { type: 'selectSession'; sessionId: string | null }
  | { type: 'join'; roomKey?: 'all' | 'team:0' | 'team:1' }
  | { type: 'leave' }
  | { type: 'move'; roomKey: 'all' | 'team:0' | 'team:1' }
  | { type: 'selfMute'; muted: boolean }
  | { type: 'selfDeafen'; deafened: boolean }
  | { type: 'peer'; memberId: string; muted: boolean; volume: number }
  | { type: 'settings'; settings: DiscordSettings }
export interface DiscordSnapshot {
  ownerId: string
  voiceIntentTicket: string
  revision: number
  available: boolean
  unavailableReason: string | null
  capabilities: {
    voice: boolean
    devices: boolean
    ptt: boolean
    friends: boolean
    presence: boolean
    invites: boolean
    microphoneTest: false
  }
  status: 'disabled' | 'authorizing' | 'connecting' | 'ready' | 'error' | 'stopping'
  accountId: string | null
  playerId: string | null
  sessionId: string | null
  callStatus: 'disconnected' | 'joining' | 'connected' | 'moving' | 'error'
  roomKey: string | null
  selfMuted: boolean
  selfDeafened: boolean
  pttActive: boolean
  inputDetected: boolean | null
  rooms: { key: string; observed?: boolean; members: DiscordMember[] }[]
  disconnected: DiscordRosterMember[]
  inputDevices: { id: string; name: string }[]
  outputDevices: { id: string; name: string }[]
  settings: DiscordSettings
  friends: DiscordRelationship[]
  invites: DiscordInvite[]
  errorCode: string | null
  errorStage?:
    | 'authorizeResult'
    | 'authorizeCode'
    | 'authorizeRedirectEmpty'
    | 'authorizeRedirect'
    | 'tokenExchange'
    | 'tokenRefresh'
    | 'tokenInstall'
    | 'inputDevice'
    | 'outputDevice'
    | null
  sdkError?: { errorType: number; errorCode: number; status: number } | null
}

// No generic provider bridge or native credentials enter the WebView.
export const nativeVoice = {
  snapshot: () => invoke<DiscordSnapshot>('discord_snapshot'),
  subscribe: (receive: (snapshot: DiscordSnapshot) => void) =>
    listen<DiscordSnapshot>('discord-state', event => receive(event.payload)),
  act: (snapshot: DiscordSnapshot, action: DiscordAction) => {
    const request = {
      ownerId: snapshot.ownerId,
      actionId: crypto.randomUUID(),
      action: structuredClone(action),
      ...(['join', 'move', 'selectSession'].includes(action.type)
        ? { voiceIntentTicket: snapshot.voiceIntentTicket }
        : {}),
    }
    return invoke<DiscordActionReceipt>('discord_action', request)
  },
}
