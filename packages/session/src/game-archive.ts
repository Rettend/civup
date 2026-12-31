import type { RankBand } from '@civup/analyzer/pace/benchmarks'
import type {
  CivupCompactPace,
  CivupPostgameReport,
  CivupPaceSection,
  CivupAnalysisEventType,
  CivupAnalysisValues,
  CivupAnalysisPlayerTurn,
  CivupColumn,
  CivupPackedRows,
  CivupPackedValues,
  StartFacts,
} from '@civup/analyzer/postgame'
import type { GameSettingsAgreement } from '@civup/game'
import {
  packPace,
  unpackPace,
  CIVUP_ANALYSIS_METRICS,
  packAnalysisValues,
  packColumn,
  packRows,
  unpackAnalysisValues,
  unpackColumn,
  unpackRows,
} from '@civup/analyzer/postgame'

export interface GameCaptureSlot {
  /** The leader the linked game has in this seat: the drafted one, or what the host's app saw. */
  leader?: string
  slot: number
  playerId: string
  team: number | null
}

interface GameCaptureIdentity {
  schemaVersion: 1
  accountId: string | null
  playerId: string
  sessionId: string
  sessionVersion: number
  /** Local association freshness only; this is not a reusable HTTP credential. */
  expiresAt: number
  /** Bounds for matching local saves, independent of when a desktop learns the slot map. */
  saveWindow?: { after: number; before: number | null }
}

export interface AssociatedGameCaptureContext extends GameCaptureIdentity {
  status: 'associated'
  matchId: string
  attemptId: string
  /** Immutable accepted attempt revision. Keeps native pending captures on their original attempt. */
  revision: number
  settingsRevision: number
  phase: 'active' | 'reported'
  slots: GameCaptureSlot[]
  settings: GameSettingsAgreement | null
  publication: 'public-after-match'
}

export type GameCaptureContext =
  | AssociatedGameCaptureContext
  | (GameCaptureIdentity &
      (
        | {
            status: 'awaiting-host'
            reason: 'not-confirmed' | 'players-changed' | 'settings-changed'
            /** Replacement hint only, never an approved association. Absent on older servers. */
            currentAttemptId?: string | null
          }
        | { status: 'unavailable'; reason: 'not-started' | 'closed' | 'match-changing' | 'mapping-changed' }
      ))

export interface GameAnalysisCoverage {
  state: 'partial' | 'unavailable'
  wholeMatch: 'unknown'
  turns: number[]
  gaps: { fromTurn: number; toTurn: number }[]
  failedCaptures: number
}

export interface GameAnalysisTurn {
  turn: number
  coverage: CivupAnalysisPlayerTurn['coverage']
  values: CivupAnalysisValues
}

export interface GameAnalysisMilestone {
  type: CivupAnalysisEventType
  turn: number
  previousTurn: number
  evidence: 'snapshot-difference'
  details: Record<string, number | boolean | string>
}

/** One enacted gold item from Civ's deal log. */
export interface GameGoldTransfer {
  turn: number
  /** Gold for a one-time payment, or gold per turn when `duration` is above zero. */
  amount: number
  /** Turns a per-turn payment runs for; 0 for a one-time payment. */
  duration: number
}

export interface PublicGameAnalysis {
  schemaVersion: 1
  status: 'completed'
  matchId: string
  attemptId: string
  settingsRevision: number
  analysisVersion: number
  metrics: typeof CIVUP_ANALYSIS_METRICS
  coverage: GameAnalysisCoverage
  players: (GameCaptureSlot & { rankBand?: RankBand | null; turns: GameAnalysisTurn[] })[]
  events: (GameAnalysisMilestone & { playerId: string })[]
  /** Gold sent between players in deals; null or absent when no deal log was recorded. */
  goldTransfers?: (GameGoldTransfer & { fromPlayerId: string; toPlayerId: string })[] | null
  /** Pace, milestones and Builder work by slot; absent in older analyses. */
  pace?: CivupPaceSection
  starts?: StartFacts[]
  military?: CivupPostgameReport['military']
  frontContacts?: CivupPostgameReport['frontContacts']
  performance: { status: 'unavailable'; reason: 'not-calibrated' }
}

export type PublicGameAnalysisResponse =
  | PublicGameAnalysis
  | CompactPublicGameAnalysis
  | {
      matchId: string
      attemptId: string
      status: 'pending' | 'failed' | 'unavailable'
    }

export interface PublicArchiveFile {
  id: string
  fileName: string
  byteLength: number
  available: boolean
}

export interface PublicGameFiles {
  matchId: string
  attemptId: string
  files: PublicArchiveFile[]
  nextCursor: string | null
}

/** Created only by the explicit authenticated Upload finished game action. Not a ServerAssociation. */
export interface ExternalGameContribution {
  archiveKind: 'external'
  gameId: string
  accountId: string | null
  playerId: string
  completion: 'uploader-attested'
  publication: 'public-after-verification'
  uploadMode: 'manual-only'
}

export interface PublicExternalGame {
  archiveKind: 'external'
  gameId: string
  completion: 'uploader-attested'
  contributedAt: number
}

export interface PublicExternalGameAnalysis extends PublicExternalGame {
  schemaVersion: 1
  status: 'completed'
  analysisVersion: number
  metrics: typeof CIVUP_ANALYSIS_METRICS
  coverage: GameAnalysisCoverage
  slots: { slot: number; team: number | null; identity: 'unverified'; turns: GameAnalysisTurn[] }[]
  events: (GameAnalysisMilestone & { slot: number })[]
  /** Gold sent between slots in deals; null or absent when no deal log was recorded. */
  goldTransfers?: (GameGoldTransfer & { from: number; to: number })[] | null
  pace?: CivupPaceSection
  performance: { status: 'unavailable'; reason: 'not-calibrated' }
}

export type PublicExternalGameAnalysisResponse =
  | PublicExternalGameAnalysis
  | CompactPublicExternalGameAnalysis
  | (PublicExternalGame & { status: 'pending' | 'failed' | 'unavailable' })

export interface PublicExternalGameFiles extends PublicExternalGame {
  files: PublicArchiveFile[]
  nextCursor: string | null
}

/** Per-turn values of one player or slot in the compact public form. */
export interface CompactGameAnalysisSeries {
  /** Left out when the subject has every report turn. */
  turns?: number[]
  coverage?: CivupColumn<GameAnalysisTurn['coverage']>
  values: CivupPackedValues
}

/** How the analysis is stored and served. Read it with `expandPublicGameAnalysis`. */
export interface CompactPublicGameAnalysis extends Omit<
  PublicGameAnalysis,
  'schemaVersion' | 'metrics' | 'players' | 'events' | 'pace'
> {
  schemaVersion: 2
  pace?: CivupCompactPace
  players: (GameCaptureSlot & { rankBand?: RankBand | null } & CompactGameAnalysisSeries)[]
  /** Shapes start with the event type; rows hold the turn and the player's position in `players`. */
  events: CivupPackedRows
  cityNames?: Record<number, string>
}

export interface CompactPublicExternalGameAnalysis extends Omit<
  PublicExternalGameAnalysis,
  'schemaVersion' | 'metrics' | 'slots' | 'events' | 'pace'
> {
  schemaVersion: 2
  pace?: CivupCompactPace
  slots: ({ slot: number; team: number | null; identity: 'unverified' } & CompactGameAnalysisSeries)[]
  /** Shapes start with the event type; rows hold the turn and the slot. */
  events: CivupPackedRows
}

// Far above any real game; stops a malformed analysis from allocating without limit before callers check it.
const MAX_EXPANDED_TURNS = 10_000
const COVERAGES = new Set(['observed', 'partial', 'missing', 'excluded', 'eliminated'])

function packSeries(turns: readonly GameAnalysisTurn[], reportTurns: readonly number[]): CompactGameAnalysisSeries {
  const turnList = turns.map(point => point.turn)
  const coverage = packColumn(turns.map(point => point.coverage))
  return {
    ...((turnList.length !== reportTurns.length || turnList.some((turn, index) => turn !== reportTurns[index])) && {
      turns: turnList,
    }),
    ...(coverage !== undefined && { coverage }),
    values: packAnalysisValues(turns),
  }
}

function unpackSeries(series: CompactGameAnalysisSeries, reportTurns: readonly number[]): GameAnalysisTurn[] | null {
  const turns = series.turns ?? reportTurns
  if (!Array.isArray(turns) || !turns.every(turn => Number.isSafeInteger(turn))) return null
  const coverage = unpackColumn(series.coverage, turns.length, (value): value is GameAnalysisTurn['coverage'] =>
    COVERAGES.has(value as string),
  )
  const values = unpackAnalysisValues(series.values, turns.length)
  if (!coverage || !values || coverage.some(value => value === null)) return null
  return turns.map((turn, index) => ({ turn, coverage: coverage[index]!, values: values[index]! }))
}

function packMilestones(events: readonly (GameAnalysisMilestone & { at: number })[]): CivupPackedRows {
  return packRows(events, event => ({ head: [event.type], fixed: [event.turn, event.at], details: event.details }))
}

function unpackMilestones(packed: unknown) {
  const rows = unpackRows(packed, 1, 2)
  if (!rows) return null
  const events: (GameAnalysisMilestone & { at: number })[] = []
  for (const { head, fixed, details } of rows) {
    if (Object.values(details).some(value => typeof value !== 'number' && typeof value !== 'boolean')) return null
    events.push({
      type: head[0] as GameAnalysisMilestone['type'],
      turn: fixed[0]!,
      previousTurn: fixed[0]! - 1,
      evidence: 'snapshot-difference',
      details: details as GameAnalysisMilestone['details'],
      at: fixed[1]!,
    })
  }
  return events
}

export function compactPublicGameAnalysis(analysis: PublicGameAnalysis): CompactPublicGameAnalysis {
  const { metrics: _metrics, players, events, pace, ...rest } = analysis
  const index = new Map(players.map((player, at) => [player.playerId, at]))
  // Older readers accept only numeric and boolean event details.
  const cityNames: Record<number, string> = {}
  const packed = packRows(events, (event, i) => {
    let details = event.details
    if (Object.hasOwn(details, 'name')) {
      const { name, ...withoutName } = details
      if (event.type === 'cityOwnerChanged' && typeof name === 'string') cityNames[i] = name
      details = withoutName
    }
    return { head: [event.type], fixed: [event.turn, index.get(event.playerId)!], details }
  })
  return {
    ...rest,
    ...(Object.keys(cityNames).length && { cityNames }),
    schemaVersion: 2,
    ...(pace && { pace: packPace(pace) }),
    players: players.map(({ turns, ...player }) => ({ ...player, ...packSeries(turns, analysis.coverage.turns) })),
    events: packed,
  }
}

/** Accepts both forms. Null when a compact analysis is malformed. */
export function expandPublicGameAnalysis(
  analysis: PublicGameAnalysis | CompactPublicGameAnalysis,
): PublicGameAnalysis | null {
  if (analysis.schemaVersion !== 2) return analysis
  if (
    !Array.isArray(analysis.players) ||
    analysis.players.length > 64 ||
    !analysis.players.every(player => player != null && typeof player === 'object') ||
    !Array.isArray(analysis.coverage?.turns) ||
    analysis.coverage.turns.length > MAX_EXPANDED_TURNS
  )
    return null
  const players: PublicGameAnalysis['players'] = []
  for (const { turns, coverage, values, ...player } of analysis.players) {
    const points = unpackSeries({ turns, coverage, values }, analysis.coverage.turns)
    if (!points) return null
    players.push({ ...player, turns: points })
  }
  const events = unpackMilestones(analysis.events)
  if (!events || events.some(event => !players[event.at])) return null
  const { pace: packedPace, cityNames, ...fields } = analysis
  events.forEach((event, i) => {
    const name = cityNames?.[i]
    if (event.type === 'cityOwnerChanged' && typeof name === 'string' && name.length <= 128) event.details.name = name
  })
  const pace = packedPace === undefined ? undefined : unpackPace(packedPace)
  if (pace === null) return null
  return {
    ...fields,
    schemaVersion: 1,
    ...(pace && { pace }),
    metrics: CIVUP_ANALYSIS_METRICS,
    players,
    events: events.map(({ at, ...event }) => ({ ...event, playerId: players[at]!.playerId })),
  }
}

export function compactPublicExternalGameAnalysis(
  analysis: PublicExternalGameAnalysis,
): CompactPublicExternalGameAnalysis {
  const { metrics: _metrics, slots, events, pace, ...rest } = analysis
  return {
    ...rest,
    schemaVersion: 2,
    ...(pace && { pace: packPace(pace) }),
    slots: slots.map(({ turns, ...slot }) => ({ ...slot, ...packSeries(turns, analysis.coverage.turns) })),
    events: packMilestones(events.map(({ slot, ...event }) => ({ ...event, at: slot }))),
  }
}

/** Accepts both forms. Null when a compact analysis is malformed. */
export function expandPublicExternalGameAnalysis(
  analysis: PublicExternalGameAnalysis | CompactPublicExternalGameAnalysis,
): PublicExternalGameAnalysis | null {
  if (analysis.schemaVersion !== 2) return analysis
  if (
    !Array.isArray(analysis.slots) ||
    analysis.slots.length > 64 ||
    !analysis.slots.every(slot => slot != null && typeof slot === 'object') ||
    !Array.isArray(analysis.coverage?.turns) ||
    analysis.coverage.turns.length > MAX_EXPANDED_TURNS
  )
    return null
  const slots: PublicExternalGameAnalysis['slots'] = []
  for (const { turns, coverage, values, ...slot } of analysis.slots) {
    const points = unpackSeries({ turns, coverage, values }, analysis.coverage.turns)
    if (!points) return null
    slots.push({ ...slot, turns: points })
  }
  const events = unpackMilestones(analysis.events)
  if (!events) return null
  const { pace: packedPace, ...fields } = analysis
  const pace = packedPace === undefined ? undefined : unpackPace(packedPace)
  if (pace === null) return null
  return {
    ...fields,
    schemaVersion: 1,
    ...(pace && { pace }),
    metrics: CIVUP_ANALYSIS_METRICS,
    slots,
    events: events.map(({ at, ...event }) => ({ ...event, slot: at })),
  }
}
