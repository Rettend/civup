import type { ChatClientMessage, ChatServerMessage } from './social.ts'
import type { VoiceServerMessage } from './voice.ts'
import type {
  DraftAction,
  CivBlitzPartialKit,
  DraftEvent,
  DraftPreviewState,
  DraftSeat,
  DraftState,
  DraftTimerConfig,
  GameSettingsAgreement,
  GameMode,
  LeaderDataVersion,
  LeaderSwapState,
  MapVoteSelection,
  MapVoteSnapshot,
  ModCheckItem,
  ModCheckReport,
} from '@civup/game'
export type * from './voice.ts'
export type * from './public-statistics.ts'
export * from './social.ts'

/** Public discovery metadata, never private draft choices or team intent. */
export interface SessionSummary {
  sessionId: string
  matchId: string | null
  phase: 'open' | 'draft' | 'swap' | 'active' | 'reported' | 'cancelled'
  mode: GameMode
  hostId: string
  version: number
  participantCount: number
  targetSize: number
  closed: boolean
  /** The draft's saved choice. An open lobby may not have a choice yet. */
  scoutingEnabled?: boolean
  gameSettings?: GameSettingsAgreement
  createdAt: number
  updatedAt: number
}

/** A seated player as anyone may see them: no party, join time or draft choices. */
export interface SessionPublicPlayer {
  playerId: string
  displayName: string | null
  avatarUrl: string | null
  slotIndex: number | null
}

/** An open lobby in discovery, with the players in it. */
export interface SessionDiscoveryEntry extends SessionSummary {
  players: SessionPublicPlayer[]
}

export interface RunningSessionEntry extends Pick<
  SessionDiscoveryEntry,
  'sessionId' | 'mode' | 'hostId' | 'participantCount' | 'targetSize' | 'players'
> {
  phase: 'draft' | 'swap' | 'active'
  gameSettings?: { ruleset: GameSettingsAgreement['ruleset']; playType?: GameSettingsAgreement['playType'] }
}

export interface SessionDiscoveryPage {
  running?: RunningSessionEntry[]
  sessions: SessionDiscoveryEntry[]
  nextCursor: string | null
  /** False between seasons, when new lobbies can only be normal games. */
  rankedAvailable?: boolean
}

/** Selected-session state, without private draft choices or party membership. */
export interface SessionStateSnapshot {
  session: SessionSummary
  /** A terminal command is saved, but its durable side effects still need repair. */
  terminalPending?: boolean
  roster: SessionPublicPlayer[]
}

/** Configuration used by SessionDO to initialize its draft subruntime. */
export interface DraftRuntimeConfig {
  gameSettings?: GameSettingsAgreement
  matchId: string
  hostId: string
  formatId: string
  seats: DraftSeat[]
  civPool: string[]
  dealOptionsSize?: number
  civBlitz?: boolean
  civBlitzOptionCount?: number
  civBlitzExcludeBbgExpanded?: boolean
  banCount?: number
  blindPicks?: boolean
  randomDraft?: boolean
  hiddenDraft?: boolean
  permanentAlly?: boolean
  duplicateFactions?: boolean
  mapVoteEnabled?: boolean
  leaderDataVersion?: LeaderDataVersion
  timerConfig?: DraftTimerConfig
  steamLobbyLink?: string | null
}

export type SessionClientMessage =
  | ChatClientMessage
  | { type: 'start' }
  /** Marks the sender ready or not ready in an open lobby. Only a hint; the host can start either way. */
  | { type: 'lobby-ready'; ready: boolean; requestId?: number; mode?: string }
  /** The sender's desktop mod check for this lobby, or null to clear it. Only item ids, never the mod list. */
  | { type: 'mod-check'; report: { items: ModCheckItem[] } | null }
  | { type: 'map-vote-selection'; selection: MapVoteSelection; requestId?: number }
  | { type: 'map-vote-confirm' }
  | { type: 'ban'; civIds: string[] }
  | { type: 'pick'; civId: string }
  | { type: 'civ-blitz-submit'; kit: CivBlitzPartialKit }
  | { type: 'preview'; action: DraftAction; civIds: string[] }
  | { type: 'cancel'; reason: 'cancel' | 'scrub' | 'revert' }
  | { type: 'leader-swap'; toSeat: number }
  | {
      type: 'config'
      banTimerSeconds: number | null
      pickTimerSeconds: number | null
    }

export type SessionServerMessage =
  | ChatServerMessage
  | VoiceServerMessage
  | { type: 'session-state'; snapshot: SessionStateSnapshot }
  | {
      type: 'lobby'
      lobbyId: string
      snapshot: unknown
      /** Seated players who marked themselves ready. Sent on the session socket only. */
      readyPlayerIds?: string[]
      readyVersion?: number
      /** Seated players' desktop mod checks. Players without the desktop app have none. */
      modChecks?: Record<string, ModCheckReport>
    }
  | { type: 'mod-checks'; lobbyId: string; checks: Record<string, ModCheckReport> }
  /** The seats or players of this match's Civ lobby changed. */
  | { type: 'civ-lobby'; sessionId: string; revision: number }
  | {
      type: 'lobby-ready'
      lobbyId: string
      readyPlayerIds: string[]
      readyVersion?: number
      requestId?: number
      retryAfterMs?: number
      rejected?: boolean
    }
  | {
      type: 'session-started'
      lobbyId: string
      matchId: string
      steamLobbyLink: string | null
      sessionAccessToken: string | null
      mode: string | null
    }
  | {
      type: 'init'
      gameSettings?: GameSettingsAgreement
      state: DraftState
      mapVote: MapVoteSnapshot
      leaderDataVersion?: LeaderDataVersion
      hostId?: string
      seatIndex: number | null
      serverNow?: number
      timerEndsAt: number | null
      completedAt: number | null
      previews: DraftPreviewState
      swapState?: LeaderSwapState | null
      steamLobbyLink?: string | null
      permanentAlly?: boolean
      hiddenDraft?: boolean
    }
  | {
      type: 'update'
      mapVoteRequestId?: number
      gameSettings?: GameSettingsAgreement
      state: DraftState
      mapVote: MapVoteSnapshot
      leaderDataVersion?: LeaderDataVersion
      hostId?: string
      events: DraftEvent[]
      serverNow?: number
      timerEndsAt: number | null
      completedAt: number | null
      previews: DraftPreviewState
      swapState?: LeaderSwapState | null
      steamLobbyLink?: string | null
      permanentAlly?: boolean
      hiddenDraft?: boolean
    }
  | { type: 'preview'; previews: DraftPreviewState }
  | { type: 'projection-update'; steamLobbyLink: string | null }
  | { type: 'error'; message: string; mapVoteRequestId?: number }
