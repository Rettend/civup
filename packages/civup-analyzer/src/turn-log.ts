/** Shared handling for Civ's turn-stamped logs, which keep appending across reloads in one Civ session. */

export const MAX_CIV_LOG_BYTES = 16 * 1024 * 1024
export const MAX_CIV_LOG_ROWS = 200_000

export interface TurnLogMerge<T> {
  records: T[]
  /** Times the turn went backwards inside a file, meaning an earlier save was loaded. */
  reloads: number
  /** Records from an abandoned timeline that a reload or a later file replaced. */
  supersededRows: number
}

/**
 * Merge versions of one log in the order they were written. When a version starts, or the turn goes
 * backwards inside one, the earlier records from that turn on are replaced. `restartTurns` are turns
 * the game is known to have been loaded at (from Player_Stats.csv, which logs every turn); the latest
 * one at or before the new turn is used, because a log can stay silent for a few turns after a load.
 */
export function mergeTurnRuns<T extends { turn: number }>(
  versions: readonly (readonly T[])[],
  restartTurns: readonly number[] = [],
): TurnLogMerge<T> {
  const restarts = [...new Set(restartTurns)].sort((a, b) => a - b)
  const result: TurnLogMerge<T> = { records: [], reloads: 0, supersededRows: 0 }
  for (const version of versions) {
    let previous: number | null = null
    for (const record of version) {
      if (previous == null || record.turn < previous) {
        if (previous != null) result.reloads++
        const cut = restarts.findLast(turn => turn <= record.turn) ?? record.turn
        const kept = result.records.filter(candidate => candidate.turn < cut)
        result.supersededRows += result.records.length - kept.length
        result.records = kept
      }
      previous = record.turn
      if (result.records.length >= MAX_CIV_LOG_ROWS) throw new Error('A game log has too many rows.')
      result.records.push(record)
    }
  }
  return result
}

/** Turns Player_Stats.csv starts at: the first turn of each file and of each reload inside one. */
export function playerStatsRestartTurns(texts: readonly string[]): number[] {
  const turns: number[] = []
  for (const text of texts) {
    checkSize(text)
    let previous: number | null = null
    for (const line of text.split(/\r?\n/)) {
      const match = /^\s*(\d{1,5})\s*,/.exec(line)
      if (!match) continue
      const turn = Number(match[1])
      if (turn > 10_000) continue
      if (previous == null || turn < previous) turns.push(turn)
      previous = turn
    }
  }
  return turns
}

export function checkSize(text: string) {
  if (text.length > MAX_CIV_LOG_BYTES) throw new Error('A game log exceeds its size limit.')
}

export function integerField(value: string | undefined, min: number, max: number) {
  if (value == null || !/^-?\d{1,10}$/.test(value)) return null
  const parsed = Number(value)
  return parsed >= min && parsed <= max ? parsed : null
}

export function typeField(value: string | undefined) {
  return value != null && /^[A-Za-z0-9_]{1,96}$/.test(value)
}
