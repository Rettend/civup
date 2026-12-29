import type { GameMode } from '@civup/game'
import { LOBBY_STATE_TTL_SECONDS } from '../match/retention.ts'

const LOBBY_ID_KEY_PREFIX = 'lobby:id:'
const LOBBY_MODE_KEY_PREFIX = 'lobby:mode:'
const LOBBY_CHANNEL_KEY_PREFIX = 'lobby:channel:'
const LOBBY_HOST_KEY_PREFIX = 'lobby:host:'
const LOBBY_BUMP_KEY_PREFIX = 'lobby:bump:'
const LOBBY_DRAFT_ROSTER_KEY_PREFIX = 'lobby:draft-roster:'
export const LOBBY_TTL = LOBBY_STATE_TTL_SECONDS

export function idKey(lobbyId: string): string {
  return `${LOBBY_ID_KEY_PREFIX}${lobbyId}`
}

export function modeIndexKey(mode: GameMode, lobbyId: string): string {
  return `${LOBBY_MODE_KEY_PREFIX}${mode}:${lobbyId}`
}

export function channelIndexKey(channelId: string, lobbyId: string): string {
  return `${LOBBY_CHANNEL_KEY_PREFIX}${channelId}:${lobbyId}`
}

export function hostKey(hostId: string): string {
  return `${LOBBY_HOST_KEY_PREFIX}${hostId}`
}

export function bumpCooldownKey(lobbyId: string): string {
  return `${LOBBY_BUMP_KEY_PREFIX}${lobbyId}`
}

export function draftRosterKey(lobbyId: string): string {
  return `${LOBBY_DRAFT_ROSTER_KEY_PREFIX}${lobbyId}`
}
