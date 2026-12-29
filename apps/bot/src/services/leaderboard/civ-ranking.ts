import type { CivLeaderboardSnapshotRow } from './civ-snapshot.ts'

export type CivLeaderboardBoard = 'picked' | 'winrate' | 'banned'

export const CIV_LEADERBOARD_MIN_WIN_RATE_PICKS = 30

export function civLeaderboardRowsForBoard(
  board: CivLeaderboardBoard,
  rows: readonly CivLeaderboardSnapshotRow[],
): CivLeaderboardSnapshotRow[] {
  if (board === 'picked') {
    return [...rows]
      .filter(row => row.picks > 0)
      .sort(
        (left, right) => right.picks - left.picks || right.wins - left.wins || left.civId.localeCompare(right.civId),
      )
  }
  if (board === 'winrate') {
    return [...rows]
      .filter(row => row.picks >= CIV_LEADERBOARD_MIN_WIN_RATE_PICKS && row.winRatePct != null)
      .sort(
        (left, right) =>
          (right.winRatePct ?? 0) - (left.winRatePct ?? 0) ||
          right.picks - left.picks ||
          left.civId.localeCompare(right.civId),
      )
  }
  return [...rows]
    .filter(row => row.bans > 0 && row.poolGames > 0)
    .sort(
      (left, right) =>
        right.bans / right.poolGames - left.bans / left.poolGames ||
        right.poolGames - left.poolGames ||
        left.civId.localeCompare(right.civId),
    )
}
