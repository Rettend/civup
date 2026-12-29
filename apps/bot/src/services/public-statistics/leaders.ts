import type { CivLeaderboardModeScope, CivLeaderboardSource } from '../leaderboard/civ-snapshot.ts'
import type { SelectedSeason } from '../season/ratings.ts'
import type { StatisticsFilter } from './query.ts'
import type { Database } from '@civup/db'
import type { GameMode } from '@civup/game'
import type {
  PublicLeaderDetail,
  PublicLeaderPage,
  PublicLeaderScope,
  PublicLeaderTier,
  PublicPlayerLeader,
} from '@civup/session/public-statistics'
import { and, eq, inArray, isNotNull, ne, sql } from 'drizzle-orm'
import {
  matches,
  matchParticipants,
  playerCivStats,
  playerMatchResults,
  playerRatingEvents,
  playerRatings,
  players,
  seasons,
  seasonRatingStates,
  tournamentMatches,
} from '@civup/db'
import { leaderboardModesToGameModes } from '@civup/game'
import { DEFAULT_MU, DEFAULT_SIGMA, DISPLAY_RATING_BASE, DISPLAY_RATING_SCALE, Z_MULTIPLIER } from '@civup/rating'
import { CIV_LEADERBOARD_MIN_WIN_RATE_PICKS, civLeaderboardRowsForBoard } from '../leaderboard/civ-ranking.ts'
import { getStoredCivLeaderboardSnapshot } from '../leaderboard/civ-snapshot.ts'
import {
  DEFAULT_GLOBAL_RATING,
  PLAYER_CIV_MIN_RANK_GAMES,
  PLAYER_CIV_SERVER_AVG_MIN_GAMES,
  PLAYER_CIV_STRICT_RANK_PRIOR_GAMES,
  PLAYER_CIV_RANK_GLOBAL_RATING_SCALE,
  PLAYER_CIV_RANK_GLOBAL_RATING_CAP,
  PLAYER_CIV_RANK_VOLUME_CAP,
  PLAYER_CIV_RANK_VOLUME_FULL_GAMES,
} from '../leaderboard/player-civ-stats.ts'
import { publicRatingSeasons } from '../player-summary/read.ts'
import { resolveSeasonSelection } from '../season/selection.ts'
import { bestFirst, ExpectedTally, shrunkDelta, tallyFor, twoTeamGames } from './expected-record.ts'
import { loadResultSeats } from './matchups.ts'
import { publicPlayerIdentity } from './players.ts'
import { publicSeason } from './query.ts'
import { ordinaryLeaderMatch, playTypeCondition, storedLeaderboardMode, storedRedDeath } from './rating-mode.ts'

const MAX_LEADER_GAMES = 1500
const MAX_LEADER_PLAYERS = 100
const MIN_LEADER_PAIR_GAMES = 5

/** Lowest delta of each tier, in percentage points. */
const TIERS: ReadonlyArray<[PublicLeaderTier, number]> = [
  ['S', 5.5],
  ['A', 2.5],
  ['B', -2.5],
  ['C', -5.5],
  ['D', Number.NEGATIVE_INFINITY],
]

export async function listPublicLeaders(
  kv: KVNamespace,
  scope: CivLeaderboardModeScope,
  sort: 'tier' | 'picks' | 'bans' | 'winRate',
  offset: number,
  limit: number,
  version: CivLeaderboardSource = 'live',
): Promise<PublicLeaderPage> {
  const snapshot = await getStoredCivLeaderboardSnapshot(kv, scope, version)
  const ready = snapshot?.historyInitialized === true
  const board = sort === 'winRate' ? 'winrate' : sort === 'bans' ? 'banned' : 'picked'
  const picks = ready ? snapshot.rows.reduce((sum, row) => sum + row.picks, 0) : 0
  const average = picks ? snapshot!.rows.reduce((sum, row) => sum + row.wins, 0) / picks : 0
  const rows = (ready ? civLeaderboardRowsForBoard(board, snapshot.rows) : []).map(row => {
    const delta =
      row.picks >= CIV_LEADERBOARD_MIN_WIN_RATE_PICKS ? shrunkDelta(row.wins, row.picks * average, row.picks) : null
    return { ...row, delta, tier: delta == null ? null : TIERS.find(([, lowest]) => delta >= lowest)![0] }
  })
  // The sort is stable, so equal and unranked leaders stay in order of picks.
  if (sort === 'tier') rows.sort((a, b) => (b.delta ?? -1000) - (a.delta ?? -1000))
  return {
    items: rows.slice(offset, offset + limit).map(row => ({
      tier: row.tier,
      delta: row.delta,
      leaderId: row.civId,
      leaderName: row.leaderName,
      picks: row.picks,
      bans: row.bans,
      wins: row.wins,
      poolGames: row.poolGames,
      pickRate: row.pickRatePct,
      firstPlaceRate: row.winRatePct,
      banRate: row.banRatePct,
    })),
    nextOffset: offset + limit < rows.length ? offset + limit : null,
    period: { id: snapshot?.periodId ?? null, label: snapshot?.label ?? '', updatedAt: snapshot?.updatedAt ?? null },
    ready,
    averageFirstPlaceRate: picks ? average * 100 : null,
    completedMatchCount: snapshot?.completedMatchCount ?? 0,
  }
}

/** The /leaders score for everyone who played a leader, as the CTEs `ranked` (one row per player) and `population`. */
function leaderRanking(
  leaderId: string,
  selected: SelectedSeason,
  gameModes: readonly GameMode[] | null,
  playType?: StatisticsFilter['playType'],
) {
  const frozen = !!selected.season && !selected.season.active
  const rating = frozen ? seasonRatingStates : playerRatings
  const conditions = and(
    eq(playerCivStats.civId, leaderId),
    selected.season ? eq(playerCivStats.seasonId, selected.season.id) : undefined,
    gameModes ? inArray(playerCivStats.gameMode, [...gameModes]) : undefined,
  )
  const prior = PLAYER_CIV_STRICT_RANK_PRIOR_GAMES
  const source =
    !playType || playType === 'all'
      ? sql`select ${playerCivStats.playerId} as player_id, ${playerCivStats.picks} as picks, ${playerCivStats.wins} as wins from ${playerCivStats} where ${conditions}`
      : sql`select ${matchParticipants.playerId} as player_id, 1 as picks, case when ${matchParticipants.placement} = 1 then 1 else 0 end as wins
      from ${matchParticipants} inner join ${matches} on ${matches.id} = ${matchParticipants.matchId}
      where ${and(eq(matchParticipants.civId, leaderId), ordinaryLeaderMatch, playTypeCondition(playType), selected.season ? eq(matches.seasonId, selected.season.id) : undefined, gameModes ? inArray(matches.gameMode, [...gameModes]) : undefined)}`
  const ranked = sql`
    with records_source as (${source}), records as (
      select source.player_id as player_id, sum(source.picks) as picks, sum(source.wins) as wins,
        max(${rating.mu}) as mu, max(${rating.sigma}) as sigma
      from records_source source left join ${rating} on ${rating.playerId} = source.player_id and ${rating.mode} = 'global'
        ${frozen ? sql`and ${seasonRatingStates.seasonId} = ${selected.season!.id}` : sql``}
      group by source.player_id
    ), totals as (
      select *, sum(picks) over () as populationPicks, sum(wins) over () as populationWins,
        min(case when mu is null or sigma is null then 0 else 1 end) over () as frozenReady,
        ${DISPLAY_RATING_BASE} + ${DISPLAY_RATING_SCALE} * ((coalesce(mu, ${DEFAULT_MU}) - ${Z_MULTIPLIER} * coalesce(sigma, ${DEFAULT_SIGMA})) - (${DEFAULT_MU} - ${Z_MULTIPLIER} * ${DEFAULT_SIGMA})) as globalRating
      from records
    ), adjusted as (
      select *, (wins + 1.0 * populationWins / populationPicks * ${prior}) / (picks + ${prior}) as adjusted,
        (picks >= ${PLAYER_CIV_MIN_RANK_GAMES}) as eligible,
        (populationPicks >= ${PLAYER_CIV_SERVER_AVG_MIN_GAMES} and (${frozen ? 1 : 0} = 0 or frozenReady = 1)) as ready
      from totals where picks > 0
    ), scored as (
      select *, adjusted + 1.0 * picks / (picks + ${prior}) * max(${-PLAYER_CIV_RANK_GLOBAL_RATING_CAP}, min(${PLAYER_CIV_RANK_GLOBAL_RATING_CAP}, (globalRating - ${DEFAULT_GLOBAL_RATING}) / ${PLAYER_CIV_RANK_GLOBAL_RATING_SCALE} * ${PLAYER_CIV_RANK_GLOBAL_RATING_CAP}))
        + min(ln(1 + picks) / ln(${PLAYER_CIV_RANK_VOLUME_FULL_GAMES + 1}), 1) * ${PLAYER_CIV_RANK_VOLUME_CAP} as score from adjusted
    ), ranked as (
      select *, row_number() over (order by eligible desc, score desc, adjusted desc, globalRating desc, picks desc, wins desc, player_id asc) as adjustedRank,
        row_number() over (order by eligible desc, 1.0 * wins / picks desc, picks desc, wins desc, player_id asc) as winRateRank,
        rank() over (order by picks desc) as gamesRank from scored
    ), population as (
      select coalesce(sum(picks), 0) as populationPicks, coalesce(sum(wins), 0) as populationWins,
        min(case when mu is null or sigma is null then 0 else 1 end) as frozenReady from records
    )`
  return { frozen, ranked }
}

/** Who plays a leader best, and the leaders it wins with and against. */
export async function getPublicLeaderDetail(
  db: Database,
  leaderId: string,
  season: StatisticsFilter['season'],
  scope: PublicLeaderScope,
): Promise<PublicLeaderDetail> {
  const selected = await resolveSeasonSelection(db, season)
  const { ranked } = leaderRanking(leaderId, selected, scope === 'all' ? null : leaderboardModesToGameModes(scope))
  const [rows, seats] = await Promise.all([
    db.all<{
      playerId: string
      displayName: string | null
      avatarUrl: string | null
      picks: number
      wins: number
    }>(sql`
      ${ranked}
      select r.player_id as playerId, ${players.displayName} as displayName, ${players.avatarUrl} as avatarUrl, r.picks, r.wins
      from ranked r inner join ${players} on ${players.id} = r.player_id
      where r.eligible and r.ready order by r.adjustedRank limit ${MAX_LEADER_PLAYERS}`),
    loadResultSeats(
      db,
      sql`select ${playerMatchResults.matchId} from ${playerMatchResults} where ${and(
        eq(playerMatchResults.leaderId, leaderId),
        selected.season ? eq(playerMatchResults.seasonId, selected.season.id) : undefined,
        scope === 'all' ? undefined : eq(playerMatchResults.mode, scope),
        eq(playerMatchResults.ordinaryLeader, true),
        // Permanent allies give FFA players a team.
        ne(playerMatchResults.gameMode, 'ffa'),
        isNotNull(playerMatchResults.team),
      )} order by ${playerMatchResults.finishedAt} desc limit ${MAX_LEADER_GAMES}`,
    ),
  ])
  const games = twoTeamGames(
    seats,
    await publicRatingSeasons(
      db,
      seats.map(seat => seat.seasonId),
    ),
  )
  const byPlayer = new Map<string, ExpectedTally>()
  const partners = new Map<string, ExpectedTally>()
  const opponents = new Map<string, ExpectedTally>()
  for (const game of games) {
    for (const own of game.seats) {
      if (own.leaderId !== leaderId) continue
      tallyFor(byPlayer, own.playerId).add(game, own.won)
      for (const seat of game.seats)
        if (seat !== own && seat.leaderId && seat.leaderId !== leaderId)
          tallyFor(seat.team === own.team ? partners : opponents, seat.leaderId).add(game, own.won)
    }
  }
  const list = (tallies: Map<string, ExpectedTally>) =>
    bestFirst(
      [...tallies].map(([id, tally]) => ({ leaderId: id, ...tally.record() })),
      MIN_LEADER_PAIR_GAMES,
    )
  const comparable = !!selected.season && scope !== 'all' && scope !== 'ffa'
  return {
    leaderId,
    scope,
    season: publicSeason(selected, season),
    players: rows.map(row => {
      const tally = byPlayer.get(row.playerId)
      return {
        player: { playerId: row.playerId, displayName: row.displayName ?? row.playerId, avatarUrl: row.avatarUrl },
        games: row.picks,
        wins: row.wins,
        ratedGames: tally?.ratedGames ?? 0,
        aboveExpected: comparable ? (tally?.aboveExpected(row.picks) ?? null) : null,
      }
    }),
    games: games.length,
    minimumGames: MIN_LEADER_PAIR_GAMES,
    partners: list(partners),
    opponents: list(opponents),
  }
}

export async function getPublicPlayerLeader(
  db: Database,
  playerId: string,
  leaderId: string,
  filter: StatisticsFilter,
): Promise<PublicPlayerLeader> {
  const selected = await resolveSeasonSelection(db, filter.season)
  const player = await publicPlayerIdentity(db, playerId)
  const contribution = await loadLeaderRatingContribution(
    db,
    playerId,
    leaderId,
    selected.season?.id ?? null,
    filter.mode,
    filter.playType,
  )
  const gameModes = filter.mode === 'all' ? null : [filter.mode]
  const { frozen, ranked } = leaderRanking(leaderId, selected, gameModes, filter.playType)
  // The existing /leaders score, evaluated over aggregate rows in SQL; only the selected player leaves D1.
  const [row] = await db.all<{
    picks: number
    wins: number
    populationPicks: number
    populationWins: number
    adjusted: number | null
    adjustedRank: number | null
    winRateRank: number | null
    gamesRank: number | null
    ready: number
  }>(sql`
    ${ranked}
    select r.picks, r.wins, p.populationPicks, p.populationWins,
      case when r.eligible and r.ready then r.adjusted * 100 end as adjusted,
      case when r.eligible and r.ready then r.adjustedRank end as adjustedRank,
      case when r.eligible and (${frozen ? 1 : 0} = 0 or p.frozenReady = 1) then r.winRateRank end as winRateRank,
      case when (${frozen ? 1 : 0} = 0 or p.frozenReady = 1) then r.gamesRank end as gamesRank,
      (p.populationPicks >= ${PLAYER_CIV_SERVER_AVG_MIN_GAMES} and (${frozen ? 1 : 0} = 0 or p.frozenReady = 1)) as ready
      from population p left join ranked r on r.player_id = ${playerId} limit 1`)
  const expected = new ExpectedTally()
  if (selected.season && filter.mode !== 'all' && filter.mode !== 'ffa' && row?.picks) {
    const seats = await loadResultSeats(
      db,
      sql`select ${playerMatchResults.matchId} from ${playerMatchResults} where ${and(
        eq(playerMatchResults.playerId, playerId),
        eq(playerMatchResults.seasonId, selected.season.id),
        eq(playerMatchResults.gameMode, filter.mode),
        eq(playerMatchResults.leaderId, leaderId),
        eq(playerMatchResults.ordinaryLeader, true),
        filter.playType && filter.playType !== 'all' ? eq(playerMatchResults.playType, filter.playType) : undefined,
      )} order by ${playerMatchResults.finishedAt} desc limit ${MAX_LEADER_GAMES}`,
    )
    const publicSeasons = await publicRatingSeasons(
      db,
      seats.map(seat => seat.seasonId),
    )
    for (const game of twoTeamGames(seats, publicSeasons))
      expected.add(game, game.seats.find(seat => seat.playerId === playerId)!.won)
  }
  return {
    playType: filter.playType ?? 'all',
    player,
    leaderId,
    season: publicSeason(selected, filter.season),
    gameMode: filter.mode,
    record: {
      leaderId,
      games: row?.picks ?? 0,
      wins: row?.wins ?? 0,
      firstPlaceRate: row?.picks ? (row.wins / row.picks) * 100 : null,
    },
    aboveExpected: expected.aboveExpected(row?.picks ?? 0),
    ratingContribution: contribution,
    ranking: {
      adjustedRank: row?.adjustedRank ?? null,
      adjustedWinRate: row?.adjusted == null ? null : Math.round(row.adjusted * 10) / 10,
      winRateRank: row?.winRateRank ?? null,
      gamesRank: row?.gamesRank ?? null,
      populationPicks: row?.populationPicks ?? 0,
      populationWins: row?.populationWins ?? 0,
      minimumPlayerGames: PLAYER_CIV_MIN_RANK_GAMES,
      minimumPopulationPicks: PLAYER_CIV_SERVER_AVG_MIN_GAMES,
      method: 'smoothed-record-rating-confidence-volume',
      ready: !!row?.ready,
    },
    analysis: { status: 'unavailable' },
  }
}

async function loadLeaderRatingContribution(
  db: Database,
  playerId: string,
  leaderId: string,
  seasonId: string | null,
  mode: string,
  playType?: import('@civup/session/public-statistics').PublicPlayTypeFilter,
): Promise<PublicPlayerLeader['ratingContribution']> {
  // Explicit Normal matches cannot contribute to a rating, regardless of the selected season/mode.
  if (playType === 'normal') return { games: 0, gained: null, lost: null, net: null, ready: false }
  const delta = sql`round(${playerRatingEvents.publicRatingAfter}) - round(${playerRatingEvents.publicRatingBefore})`
  // Materialize only this player's candidate matches so the JOIN and WHERE reuse one classification.
  const [row] = await db.all<{ games: number; missing: number; gained: number; lost: number }>(sql`
    with rated_matches as materialized (
      select ${matches.id} as match_id, ${matchParticipants.playerId} as player_id,
        ${storedLeaderboardMode} as mode, ${seasons.publicReadsEnabled} as public_reads_enabled
      from ${matchParticipants} indexed by match_participants_player_id_idx
      cross join ${matches} on ${matches.id} = ${matchParticipants.matchId}
      inner join ${seasons} on ${seasons.id} = ${matches.seasonId} and ${seasons.ratingSystem} = 'rp'
      where ${and(
        eq(matches.status, 'completed'),
        eq(matchParticipants.playerId, playerId),
        eq(matchParticipants.civId, leaderId),
        seasonId ? eq(matches.seasonId, seasonId) : undefined,
        mode === 'all' ? undefined : eq(matches.gameMode, mode),
        playTypeCondition(playType),
        sql`not ${storedRedDeath}`,
        sql`not exists(select 1 from ${tournamentMatches} where ${tournamentMatches.matchId} = ${matches.id} or ${tournamentMatches.sessionId} = ${matches.id})`,
      )}
    )
    select count(*) as games,
      coalesce(sum(case when rated.public_reads_enabled != 1 or ${playerRatingEvents.publicRatingBefore} is null or ${playerRatingEvents.publicRatingAfter} is null then 1 else 0 end), 0) as missing,
      coalesce(sum(max(0, ${delta})), 0) as gained,
      coalesce(sum(max(0, -(${delta}))), 0) as lost
    from rated_matches rated left join ${playerRatingEvents}
      on ${playerRatingEvents.matchId} = rated.match_id and ${playerRatingEvents.playerId} = rated.player_id
      and ${playerRatingEvents.mode} = rated.mode
    where rated.mode is not null`)
  const ready = !!row?.games && row.missing === 0
  return {
    games: row?.games ?? 0,
    gained: ready ? row!.gained : null,
    lost: ready ? row!.lost : null,
    net: ready ? row!.gained - row!.lost : null,
    ready,
  }
}
