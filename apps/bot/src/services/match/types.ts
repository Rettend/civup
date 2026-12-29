import type {
  DraftCancelReason,
  DraftDoublePickMetrics,
  DraftSeat,
  DraftState,
  GameMode,
  GameSettingsAgreement,
  LeaderDataVersion,
  ResolvedMapVoteResult,
} from '@civup/game'
import type { PublicRatingSnapshot } from '@civup/rating'

export interface MatchRow {
  id: string
  gameMode: string
  status: string
  createdAt: number
  completedAt: number | null
  draftData: string | null
}

export interface ParticipantRow extends PublicRatingSnapshot {
  matchId: string
  playerId: string
  team: number | null
  civId: string | null
  placement: number | null
  ratingBeforeMu: number | null
  ratingBeforeSigma: number | null
  ratingAfterMu: number | null
  ratingAfterSigma: number | null
}

export interface MatchReporterIdentity {
  userId: string
  displayName?: string | null
  avatarUrl?: string | null
}

export interface ReportInput {
  matchId: string
  reporterId: string
  /** For team and 1v1 games: "A" or "B". For FFA: player IDs in placement order, newline-separated. */
  placements: string
  /** Hidden draft reports provide final in-game leader IDs keyed by player ID. */
  leaderAssignments?: Record<string, string>
}

export interface ReportProcessingClaim {
  matchId: string
  claimId: string
  acceptedAt?: number
}

export type ReportResult =
  | {
      match: MatchRow
      participants: ParticipantRow[]
      idempotent?: boolean
      held?: boolean
      reportProcessing?: boolean
      reportFinalizing?: boolean
      reportClaim?: ReportProcessingClaim
      tournamentLinked?: boolean
      historicalSeason?: boolean
    }
  | { error: string; invalid?: boolean }

export interface ResolveMatchInput {
  matchId: string
  placements: string
  resolvedAt: number
}

export interface CancelMatchInput {
  matchId: string
  cancelledAt: number
  actorId?: string | null
  reason?: string
}

export interface CorrectMatchLeadersInput {
  matchId: string
  playerId: string
  leaderId?: string | null
  swapWithPlayerId?: string | null
  correctedAt: number
}

export interface SubstituteMatchPlayerInput {
  matchId: string
  playerId: string
  subPlayer: {
    playerId: string
    displayName: string
    avatarUrl?: string | null
  }
  correctedAt: number
}

export interface MatchLeaderCorrection {
  playerId: string
  previousCivId: string | null
  nextCivId: string | null
}

export interface MatchPlayerSubstitution {
  seatIndex: number
  previousPlayerId: string
  nextPlayerId: string
  team: number | null
  civId: string | null
  placement: number | null
}

export interface ModeratedMatchResult {
  match: MatchRow
  participants: ParticipantRow[]
  previousStatus: string
  recalculatedMatchIds: string[]
  historicalSeason?: boolean
}

export interface MatchLeaderCorrectionResult extends ModeratedMatchResult {
  corrections: MatchLeaderCorrection[]
}

export interface MatchPlayerSubstitutionResult extends ModeratedMatchResult {
  substitutions: MatchPlayerSubstitution[]
}

export type ResolveMatchResult = ModeratedMatchResult | { error: string }
export type CancelMatchResult = ModeratedMatchResult | { error: string }
export type CorrectMatchLeadersResult = MatchLeaderCorrectionResult | { error: string }
export type SubstituteMatchPlayerResult = MatchPlayerSubstitutionResult | { error: string }

export interface ManualReportedMatchPlayerInput {
  playerId: string
  displayName: string
  avatarUrl?: string | null
  civId: string
}

export interface CreateManualReportedMatchInput {
  matchId?: string
  mode: GameMode
  leaderDataVersion?: LeaderDataVersion
  /** Ranked by default. A normal game does not need a running season. */
  playType?: 'ranked' | 'normal'
  permanentAlly?: boolean
  players: ManualReportedMatchPlayerInput[]
  reporterId: string
  reportedAt: number
}

export type CreateManualReportedMatchResult = ModeratedMatchResult | { error: string }

export interface CreateRemapReportedMatchInput {
  sourceMatchId: string
  placements: ResolveMatchInput['placements']
  reporterId: string
  reportedAt: number
  matchId?: string
}

export type CreateRemapReportedMatchResult = (ModeratedMatchResult & { sourceMatchId: string }) | { error: string }

export interface CreateDraftMatchInput {
  leaderDataVersion?: LeaderDataVersion
  gameSettings?: GameSettingsAgreement
  startedAt?: number
  matchId: string
  mode: GameMode
  seats: DraftSeat[]
}

export interface ActivateDraftInput {
  gameSettings?: GameSettingsAgreement
  state: DraftState
  completedAt: number
  hostId: string
  leaderDataVersion?: LeaderDataVersion
  mapVoteResult?: ResolvedMapVoteResult | null
  hiddenDraft?: boolean
  permanentAlly?: boolean
  doublePickMetrics?: DraftDoublePickMetrics
}

export type ActivateDraftResult =
  | { match: MatchRow; participants: ParticipantRow[]; alreadyActive: boolean }
  | { error: string }

export interface CancelDraftInput {
  gameSettings?: GameSettingsAgreement
  state: DraftState
  cancelledAt: number
  reason: DraftCancelReason
  hostId: string
  leaderDataVersion?: LeaderDataVersion
  mapVoteResult?: ResolvedMapVoteResult | null
  hiddenDraft?: boolean
  permanentAlly?: boolean
  doublePickMetrics?: DraftDoublePickMetrics
  allowActive?: boolean
}

export type CancelDraftResult = { match: MatchRow; participants: ParticipantRow[] } | { error: string }

export interface PruneMatchesOptions {
  staleDraftingMs?: number
  staleActiveMs?: number
  staleCancelledMs?: number
  sessionNamespace?: DurableObjectNamespace | null
  allowDirectTerminalWriteForTests?: boolean
}

export interface PruneMatchesResult {
  removedMatchIds: string[]
  /** Unreported games that were cancelled and kept for moderator resolution. */
  scrubbedMatchIds: string[]
  clearedLiveLobbyMatchIds: string[]
}
