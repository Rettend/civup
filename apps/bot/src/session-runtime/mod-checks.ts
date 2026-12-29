import type { ModCheckReport } from '@civup/game'
import { parseModCheckReport, sameModCheckReport } from '@civup/game'

/** The latest check each player's desktop app sent, kept in memory while its socket is open. */
export type SeatModChecks = Map<string, { connectionId: string; report: ModCheckReport }>

/** Returns true when the lobby should hear about the change. A null report clears the player's check. */
export function setSeatModCheck(
  checks: SeatModChecks,
  playerId: string,
  connectionId: string,
  value: unknown,
): boolean {
  const current = checks.get(playerId)
  if (value === null) {
    if (!current) return false
    checks.delete(playerId)
    return true
  }
  const report = parseModCheckReport(value)
  if (!report) return false
  checks.set(playerId, { connectionId, report })
  return !sameModCheckReport(current?.report, report)
}

/** Clears checks sent over a closed socket. Returns true when one was cleared. */
export function dropSeatModChecks(checks: SeatModChecks, connectionId: string): boolean {
  let changed = false
  for (const [playerId, entry] of checks) {
    if (entry.connectionId !== connectionId) continue
    checks.delete(playerId)
    changed = true
  }
  return changed
}

/** Only seated players' checks are shared with the lobby. */
export function seatModCheckSnapshot(
  checks: SeatModChecks,
  slots: readonly (string | null)[],
): Record<string, ModCheckReport> {
  const result: Record<string, ModCheckReport> = {}
  for (const playerId of slots) {
    const entry = playerId ? checks.get(playerId) : undefined
    if (playerId && entry) result[playerId] = entry.report
  }
  return result
}
