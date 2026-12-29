/** Authenticated host observations, not proof that the game is unmodified. */
export type AutomaticMatchOutcome =
  | {
      type: 'victory'
      victoryType: 'science' | 'culture' | 'domination' | 'religious' | 'diplomatic' | 'score'
      winner: { slot: number } | { team: number }
    }
  | { type: 'concession'; losingTeam: number; winningTeam?: number }

/** POST /api/games/:sessionId/attempts/:attemptId/report. Actor identity comes from Gau. */
export interface AutomaticMatchResultRequest {
  requestId: string
  expectedVersion: number
  expectedRevision: number
  attemptRevision: number
  /** The complete approved slot/player map, with the game's observed team values. -1 means no team. */
  slots: Array<{ slot: number; playerId: string; gameTeam: number | null }>
  evidence: {
    source: 'native-host'
    stream: string
    sequence: number
    observedAt: number
    outcome: AutomaticMatchOutcome
  }
}

export interface AutomaticMatchResultResponse {
  ok: true
  requestId: string
  acceptedAt: number
  appliedAt: number
  /** Initial result notifications always use result revision 0. */
  revision: 0
  idempotent?: boolean
}

/** HTTP 503 after durable acceptance. Retry the unchanged request, including its original fences. */
export interface AutomaticMatchResultPendingResponse {
  error: string
  accepted: true
  requestId: string
  acceptedAt: number
}
