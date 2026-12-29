import type { Database } from '@civup/db'
import type { RankProof, RankProofGame } from '@civup/rating'
import { and, eq, sql } from 'drizzle-orm'
import { playerRatingEvents, seasonRankProofs, seasonRatingStates } from '@civup/db'
import { RANK_PROOF_RULES } from '@civup/rating'
import { inJson as inArray } from '../db/in-json.ts'

export const rankProofKey = (playerId: string, mode: string) => `${playerId}:${mode}`

/**
 * Each player's team size and strongest opponent's RP for one game. A player without a team has no
 * teammates and every other player is an opponent. The opponent's RP is null when no opponent has a known RP.
 */
export function rankGameFacts(
  participants: ReadonlyArray<{ playerId: string; team: number | null }>,
  ratingBefore: ReadonlyMap<string, number | null>,
): Map<string, { teamSize: number; opponentRating: number | null }> {
  return new Map(
    participants.map(player => {
      const teamSize = player.team == null ? 1 : participants.filter(other => other.team === player.team).length
      const opponents = participants.filter(
        other => other.playerId !== player.playerId && (player.team == null || other.team !== player.team),
      )
      const ratings = opponents.flatMap(other => ratingBefore.get(other.playerId) ?? [])
      const opponentRating = ratings.length ? Math.max(...ratings) : null
      return [player.playerId, { teamSize, opponentRating }]
    }),
  )
}

/**
 * Stored recent-wins proof for each player and mode this season. Every mode state has a proof, and a mode
 * state without a stored row has no recent strong wins. Pairs without a mode state are missing.
 */
export async function loadRankProofs(
  db: Database,
  seasonId: string,
  playerIds: readonly string[],
): Promise<Map<string, RankProof>> {
  const ids = [...new Set(playerIds)]
  const proofs = new Map<string, RankProof>()
  for (let offset = 0; offset < ids.length; offset += 400) {
    const rows = await db
      .select({
        playerId: seasonRatingStates.playerId,
        mode: seasonRatingStates.mode,
        seasonGames: seasonRatingStates.seasonGames,
        tier1: sql<number>`coalesce(${seasonRankProofs.recentTier1Wins}, 0)`,
        tier2: sql<number>`coalesce(${seasonRankProofs.recentTier2Wins}, 0)`,
        tier3: sql<number>`coalesce(${seasonRankProofs.recentTier3Wins}, 0)`,
      })
      .from(seasonRatingStates)
      .leftJoin(
        seasonRankProofs,
        and(
          eq(seasonRankProofs.seasonId, seasonRatingStates.seasonId),
          eq(seasonRankProofs.playerId, seasonRatingStates.playerId),
          eq(seasonRankProofs.mode, seasonRatingStates.mode),
        ),
      )
      .where(
        and(
          eq(seasonRatingStates.seasonId, seasonId),
          inArray(seasonRatingStates.playerId, ids.slice(offset, offset + 400)),
        ),
      )
    for (const row of rows) {
      if (row.mode === 'global') continue
      proofs.set(rankProofKey(row.playerId, row.mode), {
        seasonGames: row.seasonGames,
        tier1: row.tier1,
        tier2: row.tier2,
        tier3: row.tier3,
      })
    }
  }
  return proofs
}

/** The values a writer stores in season_rank_proofs for one mode state. */
export function rankProofColumns(proof: RankProof) {
  return { recentTier1Wins: proof.tier1, recentTier2Wins: proof.tier2, recentTier3Wins: proof.tier3 }
}

/**
 * The latest recorded games for each player in one mode this season, oldest first. Uses the season chain index.
 * By default it stops one short of the window so a writer can append the game it is recording.
 * `beforeSequence` only reads games recorded before that report sequence, for all players or per player.
 */
export async function loadRecentRankGames(
  db: Database,
  input: {
    seasonId: string
    mode: string
    playerIds: readonly string[]
    limit?: number
    beforeSequence?: number | ReadonlyMap<string, number>
  },
): Promise<Map<string, Array<RankProofGame & { sequence: number }>>> {
  const limit = input.limit ?? RANK_PROOF_RULES.window - 1
  const ids = [...new Set(input.playerIds)]
  const games = new Map<string, Array<RankProofGame & { sequence: number }>>()
  if (!ids.length || limit <= 0) return games
  const before = input.beforeSequence
  const limits = JSON.stringify(
    ids.map(id => [id, before == null ? null : typeof before === 'number' ? before : (before.get(id) ?? null)]),
  )
  const rows = await db.all<{
    player_id: string
    seq: number
    won: number
    team_size: number | null
    opponent_rating: number | null
  }>(sql`
    select player_id, seq, won, team_size, opponent_rating from (
      select ${playerRatingEvents.playerId} player_id, ${playerRatingEvents.publicSequence} seq,
        ${playerRatingEvents.winsDelta} > 0 won, ${playerRatingEvents.teamSize} team_size, ${playerRatingEvents.opponentRating} opponent_rating,
        row_number() over (partition by ${playerRatingEvents.playerId} order by ${playerRatingEvents.publicSequence} desc) n
      from ${playerRatingEvents}
      where ${playerRatingEvents.seasonId} = ${input.seasonId} and ${playerRatingEvents.mode} = ${input.mode}
        and ${playerRatingEvents.publicSequence} is not null
        and ${inArray(playerRatingEvents.playerId, ids)}
        and ${
          before == null
            ? sql`1`
            : sql`${playerRatingEvents.publicSequence} < (
          select json_extract(value, '$[1]') from json_each(${limits}) where json_extract(value, '$[0]') = ${playerRatingEvents.playerId})`
        }
    ) where n <= ${limit} order by player_id, seq`)
  for (const row of rows) {
    const list = games.get(rankProofKey(row.player_id, input.mode)) ?? []
    list.push({ sequence: row.seq, won: !!row.won, teamSize: row.team_size ?? 1, opponentRating: row.opponent_rating })
    games.set(rankProofKey(row.player_id, input.mode), list)
  }
  return games
}
