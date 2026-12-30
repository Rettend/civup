import type { PublicMatch } from './public-data'
import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import { invoke } from '@tauri-apps/api/core'
import { parsePostgameReport } from '@civup/analyzer/postgame'
import { reviewPlayers } from '@civup/analyzer/review-values'
import { withLoggedYields } from './analysis-view'
import { boundAnalysis } from './statistics-model'

export function localMatchDetails(
  report: CivupPostgameReport,
  match: PublicMatch,
  leaderType: (id: string) => string | null,
  attempt: string,
): PublicGameAnalysis | null {
  const seats = reviewPlayers(report)
  if (!report.coverage.turns.length || seats.length !== match.participants.length) return null
  const bySlot = new Map<number, string>()
  const players: PublicGameAnalysis['players'] = []
  for (const { playerId, leaderId, team } of match.participants) {
    const leader = leaderId && leaderType(leaderId)
    if (!leader) return null
    const found = seats.filter(
      seat => (seat.identities[0]?.leader || report.pace?.players.find(p => p.slot === seat.slot)?.leader) === leader,
    )
    const seat = found[0]
    if (!seat || found.length !== 1 || bySlot.has(seat.slot)) return null
    bySlot.set(seat.slot, playerId)
    players.push({ playerId, team, slot: seat.slot, turns: withLoggedYields(report, seats, seat.slot, seat.turns) })
  }
  const { state, wholeMatch, turns, gaps, failed } = report.coverage
  return boundAnalysis(
    {
      status: 'completed',
      schemaVersion: 1,
      analysisVersion: report.analysisVersion,
      matchId: match.id,
      attemptId: attempt,
      settingsRevision: match.gameSettings?.revision ?? 0,
      metrics: report.metrics,
      coverage: { state, wholeMatch, turns, gaps, failedCaptures: failed.length },
      players,
      events: report.events.flatMap(({ slot, type, turn, previousTurn, evidence, details }) => {
        const playerId = bySlot.get(slot)
        if (!playerId) return []
        const fields: Record<string, number | boolean | string> = {}
        for (const [key, value] of Object.entries(details))
          if (value != null && !Array.isArray(value)) fields[key] = value
        return [{ playerId, type, turn, previousTurn, evidence, details: fields }]
      }),
      goldTransfers:
        report.goldTransfers?.flatMap(({ from, to, amount, duration, turn }) => {
          const fromPlayerId = bySlot.get(from)
          const toPlayerId = bySlot.get(to)
          return fromPlayerId && toPlayerId ? [{ fromPlayerId, toPlayerId, amount, duration, turn }] : []
        }) ?? null,
      pace: report.pace,
      starts: report.starts,
      military: report.military,
      frontContacts: report.frontContacts,
      performance: { status: 'unavailable', reason: 'not-calibrated' },
    },
    match,
  )
}

export function preferDetails(local: PublicGameAnalysis | null, remote: PublicGameAnalysis | null) {
  if (
    !local ||
    (remote && (remote.matchId !== local.matchId || remote.coverage.turns.length > local.coverage.turns.length))
  )
    return remote
  return local
}

export async function savedMatchDetails(match: PublicMatch, signal: AbortSignal) {
  const ids = await invoke<string[]>('companion_match_analyses', { matchId: match.id })
  if (!ids?.length || signal.aborted) return null
  const { draftLeaderType } = await import('@civup/civ6-mod/leader-types')
  let best: PublicGameAnalysis | null = null
  for (const id of ids) {
    if (signal.aborted) return null
    try {
      const game = JSON.parse(await invoke<string>('companion_analysis', { id }))
      if (signal.aborted || !game.matchIds?.includes(match.id)) continue
      const value = localMatchDetails(
        parsePostgameReport(game.report),
        match,
        draftLeaderType,
        game.rankedAttempt ?? id,
      )
      best = preferDetails(best, value)
    } catch {
      // A deleted or locked recording does not prevent reading another copy.
    }
  }
  return best
}
