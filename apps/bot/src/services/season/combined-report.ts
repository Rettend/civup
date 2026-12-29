import type { StoredRatingSummaryRow } from '../match/report.ts'
import type { ParticipantRow } from '../match/types.ts'
import type { SeasonGlobalState, SeasonModeState } from './combined-state.ts'
import type { playerRatingEvents } from '@civup/db'
import type { CombinedRatingMode, CombinedGlobalState } from '@civup/rating'
import { placementPrior, combinedGlobalPrior, combinedModePrior, combinedRatingDay } from '@civup/rating'
import { buildPermanentAllyFfaPlacementByPlayerId } from '../match/permanent-ally.ts'
import { rankGameFacts } from '../ranked/rank-proof.ts'
import { applyRatedReport, sharedModePrior, globalStateColumns, modeStateColumns } from './combined-state.ts'

/**
 * One season rating chain under the combined rules: the stored summary, the season counters and the exact
 * engine state. mu and sigma only mirror the engine state for old readers: global rows hold m and sqrt(v),
 * shared-v1 mode rows their own m and sqrt(v), hybrid rows d and sqrt(w).
 */
export type CombinedChain<E extends SeasonGlobalState | SeasonModeState = SeasonGlobalState | SeasonModeState> =
  StoredRatingSummaryRow & {
    publicRating: number
    publicDecay: null
    seasonGames: number
    seasonWins: number
    engineState: E
  }

interface EvidenceDelta {
  importedGames: number
  effectiveGames: number
  winsVsTier1: number
  winsVsTier2Plus: number
  effectiveWinsVsTier1: number
  effectiveWinsVsTier2Plus: number
}

const noQualityWins = { winsVsTier1: 0, winsVsTier2Plus: 0, effectiveWinsVsTier1: 0, effectiveWinsVsTier2Plus: 0 }

export interface CombinedSeasonReportInput {
  match: { id: string; gameMode: string; isOld: boolean; createdAt: number }
  mode: CombinedRatingMode
  placement?: boolean
  sharedMode: boolean
  /** The match's game mode and permanent-ally setting, which decide who won an FFA with allies. */
  context: { mode: string; permanentAlly: boolean }
  seasonStartsAt: number
  acceptedAt: number
  /** Placements as reported: every side the same size, numbered from 1. */
  participants: readonly ParticipantRow[]
  evidenceByPlayerId: ReadonlyMap<string, EvidenceDelta>
  /** Rows from buildMatchEvidence, which pair permanent allies; rank game facts read them. */
  evidenceRows: readonly ParticipantRow[]
  /** Each participant's chains before the report. Missing chains start from the priors. */
  global: ReadonlyMap<string, CombinedChain<SeasonGlobalState>>
  modes: ReadonlyMap<string, CombinedChain<SeasonModeState>>
  /** Formula and calibration versions recorded on a player's event in a scope. */
  versions: (
    playerId: string,
    scope: 'global' | CombinedRatingMode,
  ) => {
    formulaVersion: string
    calibrationVersion: string
  }
}

export type CombinedEvent = typeof playerRatingEvents.$inferInsert

export interface CombinedPlayerUpdate {
  playerId: string
  global: { chain: CombinedChain<SeasonGlobalState>; event: CombinedEvent }
  mode: { chain: CombinedChain<SeasonModeState>; event: CombinedEvent }
}

/** A chain that has not played yet: priors, no season games, and the summary counters it carries. */
export function freshCombinedChain<E extends SeasonGlobalState | SeasonModeState>(
  playerId: string,
  mode: StoredRatingSummaryRow['mode'],
  engineState: E,
  global: Pick<CombinedGlobalState, 'bm'> | SeasonGlobalState | null,
  carried?: Partial<StoredRatingSummaryRow>,
): CombinedChain<E> {
  const fields =
    mode === 'global'
      ? globalStateColumns(engineState as SeasonGlobalState)
      : modeStateColumns(global ?? combinedGlobalPrior(), engineState as SeasonModeState)
  return {
    playerId,
    mode,
    gamesPlayed: carried?.gamesPlayed ?? 0,
    wins: carried?.wins ?? 0,
    importedGames: carried?.importedGames ?? 0,
    effectiveGames: engineState.e,
    winsVsTier1: carried?.winsVsTier1 ?? 0,
    winsVsTier2Plus: carried?.winsVsTier2Plus ?? 0,
    effectiveWinsVsTier1: carried?.effectiveWinsVsTier1 ?? 0,
    effectiveWinsVsTier2Plus: carried?.effectiveWinsVsTier2Plus ?? 0,
    lastPlayedAt: carried?.lastPlayedAt ?? null,
    updatedAt: carried?.updatedAt ?? null,
    ...fields,
    publicDecay: null,
    seasonGames: 0,
    seasonWins: 0,
    engineState,
  }
}

/** Rebuild both chains for the players in one accepted report. */
export function applyCombinedSeasonReport(input: CombinedSeasonReportInput): CombinedPlayerUpdate[] {
  const { match, mode, acceptedAt } = input
  const rows = input.participants
    .map(row => {
      if (!Number.isSafeInteger(row.placement) || row.placement! < 1)
        throw new Error('Reported season match has incomplete placements.')
      return { ...row, placement: row.placement! }
    })
    // Placement, then player id as SQLite orders text: this order fixes the order of the floating-point sums.
    .sort((a, b) => a.placement - b.placement || (a.playerId < b.playerId ? -1 : a.playerId > b.playerId ? 1 : 0))
  const day = combinedRatingDay(acceptedAt, input.seasonStartsAt)
  const allyPlacements =
    input.context.permanentAlly && input.context.mode === 'ffa'
      ? buildPermanentAllyFfaPlacementByPlayerId([...input.participants])
      : null
  if (allyPlacements && 'error' in allyPlacements) throw new Error(allyPlacements.error)
  const before = new Map(
    rows.map(row => {
      const global =
        input.global.get(row.playerId) ??
        freshCombinedChain(row.playerId, 'global', input.placement ? placementPrior() : combinedGlobalPrior(), null)
      const own =
        input.modes.get(row.playerId) ??
        freshCombinedChain(
          row.playerId,
          mode,
          input.placement ? placementPrior() : input.sharedMode ? sharedModePrior() : combinedModePrior(),
          global.engineState,
        )
      // Only hybrid RP follows the player's base, which games in other modes also move.
      return [
        row.playerId,
        { global, mode: { ...own, ...modeStateColumns(global.engineState, own.engineState) } },
      ] as const
    }),
  )
  const outcomes = applyRatedReport(
    {
      mode,
      day,
      imported: match.isOld,
      players: rows.map(row => ({
        playerId: row.playerId,
        placement: row.placement,
        global: before.get(row.playerId)!.global.engineState,
        mode: before.get(row.playerId)!.mode.engineState,
      })),
    },
    input.sharedMode,
    !!input.placement,
  )
  const modeRatingBefore = new Map(rows.map(row => [row.playerId, before.get(row.playerId)!.mode.publicRating]))
  const facts = rankGameFacts([...input.evidenceRows], modeRatingBefore)
  return outcomes.map(outcome => {
    const row = rows.find(item => item.playerId === outcome.playerId)!
    const previous = before.get(outcome.playerId)!
    const evidence = input.evidenceByPlayerId.get(outcome.playerId)
    if (!evidence) throw new Error('A reported player has no match evidence.')
    const won = (allyPlacements ? allyPlacements.get(outcome.playerId) : row.placement) === 1
    const lastPlayedAt = (old: number | null) => (match.isOld ? old : Math.max(old ?? 0, acceptedAt))
    const advance = <E extends SeasonGlobalState | SeasonModeState>(
      chain: CombinedChain<E>,
      engineState: E,
      fields: { mu: number; sigma: number; publicRating: number },
      quality: typeof noQualityWins,
    ): CombinedChain<E> => ({
      ...chain,
      ...fields,
      gamesPlayed: chain.gamesPlayed + 1,
      wins: chain.wins + (won ? 1 : 0),
      importedGames: chain.importedGames + evidence.importedGames,
      // Rank minimums count the engine's games, imports at half weight.
      effectiveGames: engineState.e,
      winsVsTier1: chain.winsVsTier1 + quality.winsVsTier1,
      winsVsTier2Plus: chain.winsVsTier2Plus + quality.winsVsTier2Plus,
      effectiveWinsVsTier1: chain.effectiveWinsVsTier1 + quality.effectiveWinsVsTier1,
      effectiveWinsVsTier2Plus: chain.effectiveWinsVsTier2Plus + quality.effectiveWinsVsTier2Plus,
      lastPlayedAt: lastPlayedAt(chain.lastPlayedAt),
      updatedAt: acceptedAt,
      publicDecay: null,
      seasonGames: chain.seasonGames + 1,
      seasonWins: chain.seasonWins + (won ? 1 : 0),
      engineState,
    })
    const quality = {
      winsVsTier1: evidence.winsVsTier1,
      winsVsTier2Plus: evidence.winsVsTier2Plus,
      effectiveWinsVsTier1: evidence.effectiveWinsVsTier1,
      effectiveWinsVsTier2Plus: evidence.effectiveWinsVsTier2Plus,
    }
    const global = advance(previous.global, outcome.global, globalStateColumns(outcome.global), quality)
    const modeChain = advance(
      previous.mode,
      outcome.mode,
      modeStateColumns(outcome.global, outcome.mode),
      noQualityWins,
    )
    const event = (
      scope: 'global' | CombinedRatingMode,
      from: CombinedChain,
      to: CombinedChain,
      deltas: typeof noQualityWins,
    ): CombinedEvent => ({
      matchId: match.id,
      playerId: outcome.playerId,
      mode: scope,
      gameMode: match.gameMode,
      ratingBeforeMu: from.mu,
      ratingBeforeSigma: from.sigma,
      ratingAfterMu: to.mu,
      ratingAfterSigma: to.sigma,
      gamesDelta: 1,
      winsDelta: won ? 1 : 0,
      importedGamesDelta: evidence.importedGames,
      // As in live reports: the game's weight, while the row itself holds the engine's count.
      effectiveGamesDelta: evidence.effectiveGames,
      winsVsTier1Delta: deltas.winsVsTier1,
      winsVsTier2PlusDelta: deltas.winsVsTier2Plus,
      effectiveWinsVsTier1Delta: deltas.effectiveWinsVsTier1,
      effectiveWinsVsTier2PlusDelta: deltas.effectiveWinsVsTier2Plus,
      matchCreatedAt: match.createdAt,
      matchCompletedAt: match.isOld ? match.createdAt : acceptedAt,
      updatedAt: acceptedAt,
      publicRatingBefore: from.publicRating,
      publicRatingAfter: to.publicRating,
      publicFormulaVersion: input.versions(outcome.playerId, scope).formulaVersion,
      publicCalibrationVersion: input.versions(outcome.playerId, scope).calibrationVersion,
      publicDecayBefore: null,
      publicDecayAfter: null,
      publicDecayDelta: 0,
      ...(scope === 'global'
        ? {}
        : {
            teamSize: facts.get(outcome.playerId)!.teamSize,
            opponentRating: facts.get(outcome.playerId)!.opponentRating,
          }),
    })
    return {
      playerId: outcome.playerId,
      global: { chain: global, event: event('global', previous.global, global, quality) },
      mode: { chain: modeChain, event: event(mode, previous.mode, modeChain, noQualityWins) },
    }
  })
}
