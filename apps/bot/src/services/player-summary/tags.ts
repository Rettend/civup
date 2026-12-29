import type { StoredLeaderRecord, StoredRecentResult } from './summaries.ts'
import type { PublicModeRank, PublicPlayerTag } from '@civup/session/public-statistics'

const DAY_MS = 24 * 60 * 60_000

/** Starting points, to tune on real data. */
export const PLAYER_TAG_RULES = {
  maxTags: 3,
  streakGames: 3,
  breakDays: 30,
  /** On the profile, a return counts as recent for this long. */
  returnRecentDays: 7,
  /** A lobby is the player's first game of the day when they haven't played for this long. */
  firstGameGapHours: 12,
  newToRankedGames: 5,
  topPosition: 10,
  /** Leader tags need this many games with a known leader. */
  leaderGames: 10,
  mainShare: 0.25,
  specialistShare: 0.5,
  flexibleLeaders: 10,
  flexibleWindow: 20,
} as const

export interface PlayerTagInput {
  /** Newest first. */
  recent: readonly StoredRecentResult[]
  leaders: readonly StoredLeaderRecord[]
  lastPlayedAt: number | null
  /** Ranked games on the ladder in the selected season, whether or not RP is public. */
  rankedGames: number
  /** The ladder's rank row; null when the player has no rating on it or ratings are hidden. */
  rank: PublicModeRank | null
  /**
   * "lobby" describes the game the player is about to play, so time since the last game matters;
   * "profile" describes recent play only.
   */
  context: 'lobby' | 'profile'
  now: number
}

/** Tags for one player and ladder, most notable first, at most three. */
export function playerTags(input: PlayerTagInput): PublicPlayerTag[] {
  const rules = PLAYER_TAG_RULES
  const tags: PublicPlayerTag[] = []
  const add = (id: PublicPlayerTag['id'], values: PublicPlayerTag['values']) => tags.push({ id, values, sample: null })

  const position = input.rank?.rank
  if (position != null && position <= rules.topPosition) add('top-10', { position })

  const [last, previous] = input.recent
  let streak = 0
  while (streak < input.recent.length && input.recent[streak]!.won === last?.won) streak++
  const onStreak = streak >= rules.streakGames
  if (last && onStreak) add(last.won ? 'hot-streak' : 'cold-streak', { games: streak })

  const breakDays =
    input.lastPlayedAt == null
      ? null
      : input.context === 'lobby'
        ? (input.now - input.lastPlayedAt) / DAY_MS
        : last && previous && input.now - last.at <= rules.returnRecentDays * DAY_MS
          ? (last.at - previous.at) / DAY_MS
          : null
  const onBreak = breakDays != null && breakDays >= rules.breakDays
  if (onBreak) add('back-after-break', { days: Math.floor(breakDays) })

  if (input.rankedGames < rules.newToRankedGames) add('new-to-ranked', { games: input.rankedGames })

  const leaderTag = leaderExperience(input.leaders)
  if (leaderTag) add(leaderTag.id, leaderTag.values)
  const window = input.recent.slice(0, rules.flexibleWindow)
  const different = new Set(window.flatMap(row => (row.leaderId ? [row.leaderId] : []))).size
  if (different >= rules.flexibleLeaders) add('flexible', { leaders: different, games: window.length })

  if (
    input.context === 'lobby' &&
    !onBreak &&
    input.lastPlayedAt != null &&
    input.now - input.lastPlayedAt >= rules.firstGameGapHours * 60 * 60_000
  )
    add('first-game-today', { lastPlayedAt: input.lastPlayedAt })

  if (last && !onStreak) add(last.won ? 'good-mood' : 'bad-mood', { matchId: last.matchId })

  return tags.slice(0, rules.maxTags)
}

function leaderExperience(records: readonly StoredLeaderRecord[]): Omit<PublicPlayerTag, 'sample'> | null {
  const rules = PLAYER_TAG_RULES
  const total = records.reduce((sum, [, games]) => sum + games, 0)
  if (total < rules.leaderGames) return null
  const [first, second] = [...records].sort(
    (left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0),
  )
  if (first![1] / total >= rules.specialistShare)
    return { id: 'specialist', values: { leaderId: first![0], share: Math.round((first![1] / total) * 100) } }
  if (second && (first![1] + second[1]) / total >= rules.specialistShare) {
    return {
      id: 'specialist',
      values: {
        leaderId: first![0],
        secondLeaderId: second[0],
        share: Math.round(((first![1] + second[1]) / total) * 100),
      },
    }
  }
  // A main stands out from the next leader.
  if (first![1] / total >= rules.mainShare && first![1] > (second?.[1] ?? 0))
    return { id: 'main', values: { leaderId: first![0], games: first![1] } }
  return null
}
