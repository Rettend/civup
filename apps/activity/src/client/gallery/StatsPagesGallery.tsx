// The leaders, players and player-leader pages, drawn from the same synthetic matches as the rest of the gallery.
import type { LeaderDetail, LeaderPage, MatchPage, PlayerLeader, PublicRead } from '../client/public-data'
import type { PublicExpectedRecord, PublicLeaderScope, PublicPlayerMatchups } from '@civup/session/public-statistics'
import { useNavigate, useParams, useSearchParams } from '@solidjs/router'
import { onSettled } from 'solid-js'
import { getLeaders } from '@civup/game'
import { LeadersView } from '../client/LeadersPage'
import { staticFeed } from '../client/match-feed'
import { PlayerLeaderView } from '../client/PlayerLeaderPage'
import { PlayersView } from '../client/PlayersPage'
import { searchValue } from '../client/public-data'
import { leaderInfo } from '../components/stats/format'
import { allMatches, PLAYERS, PROFILE_FIXTURES } from './fixtures'
import { HISTORY_SEASONS, seeded, seedOf } from './fixtures-stats'

const PAGE = 20
const SEASON = {
  selection: 'current',
  id: HISTORY_SEASONS[0].id,
  number: HISTORY_SEASONS[0].number,
  label: HISTORY_SEASONS[0].label,
} as const
const ready = <T,>(data: T | null): PublicRead<T> => (data ? { status: 'ready', data } : { status: 'missing' })

const DAY = 86_400_000
const LEADER_IDS = getLeaders('live').map(leader => leader.id)
const round = (value: number) => Math.round(value * 10) / 10

/** Binomial wins for a true strength, so small samples swing as they do in real records. */
function winsFor(random: () => number, games: number, rate: number) {
  return Array.from({ length: games }).filter(() => random() < rate).length
}

function expectedRecord(random: ReturnType<typeof seeded>, games: number): PublicExpectedRecord {
  const expected = 0.42 + random.random() * 0.16
  const wins = winsFor(random.random, games, expected + (random.random() - 0.5) * 0.36)
  return {
    games,
    wins,
    expectedRate: round(expected * 100),
    delta: round(((wins - games * expected) / (games + 20)) * 100),
  }
}

function leaderPage(scope: string): LeaderPage {
  const random = seeded(seedOf(`tier:${scope}`))
  const games = { duel: 640, duo: 820, squad: 1180 }[scope] ?? 2960
  const average = scope === 'all' ? 0.46 : 0.5
  const items = LEADER_IDS.map(leaderId => {
    const poolGames = Math.round(games * (0.6 + random.random() * 0.3))
    const picks = Math.round(poolGames * random.random() ** 2 * 0.22) + 4
    const bans = Math.round(poolGames * random.random() ** 3 * 0.5)
    const wins = winsFor(random.random, picks, average + (random.random() - 0.5) * 0.2)
    const delta = picks >= 30 ? round(((wins - picks * average) / (picks + 20)) * 100) : null
    return {
      tier:
        delta == null
          ? null
          : delta >= 5.5
            ? ('S' as const)
            : delta >= 2.5
              ? ('A' as const)
              : delta >= -2.5
                ? ('B' as const)
                : delta >= -5.5
                  ? ('C' as const)
                  : ('D' as const),
      delta,
      leaderId,
      leaderName: leaderInfo(leaderId)?.name ?? leaderId,
      picks,
      bans,
      wins,
      poolGames,
      pickRate: (picks / poolGames) * 100,
      banRate: (bans / poolGames) * 100,
      firstPlaceRate: (wins / picks) * 100,
    }
  })
  return {
    items,
    nextOffset: null,
    period: { id: 'draft-period-12', label: 'Draft period 12', updatedAt: allMatches()[0]?.completedAt ?? null },
    ready: true,
    averageFirstPlaceRate: average * 100,
    completedMatchCount: games,
  }
}

function leaderDetail(leaderId: string, scope: PublicLeaderScope): LeaderDetail {
  const random = seeded(seedOf(`${leaderId}:${scope}`))
  const teams = scope === 'duo' || scope === 'squad' || scope === 'all'
  const records = (count: number) =>
    random
      .shuffle(LEADER_IDS.filter(id => id !== leaderId))
      .slice(0, count)
      .map(id => ({ leaderId: id, ...expectedRecord(random, random.between(5, 46)) }))
  return {
    leaderId,
    scope,
    season: SEASON,
    players: PLAYERS.slice(0, 16).map((player, index) => {
      const games = random.between(5, 42)
      const record = expectedRecord(random, games)
      return {
        player,
        games,
        wins: winsFor(random.random, games, 0.66 - index * 0.02),
        ratedGames: games - (index % 6 === 4 ? 2 : 0),
        aboveExpected: scope === 'all' || scope === 'ffa' || index % 6 === 4 ? null : record.delta,
      }
    }),
    games: scope === 'ffa' ? 0 : 420,
    minimumGames: 5,
    partners: teams ? records(24) : [],
    opponents: scope === 'ffa' ? [] : records(36),
  }
}

/** Team records for a profile with games; a new player has none. */
export function matchupsRead(playerId: string): PublicRead<PublicPlayerMatchups> {
  const fixture = PROFILE_FIXTURES[playerId]
  const random = seeded(seedOf(`matchups:${playerId}`))
  const some = !!fixture?.profile.record.games
  const own = fixture?.profile.leaders.map(row => row.leaderId) ?? []
  const now = allMatches()[0]?.completedAt ?? 0
  return ready({
    season: SEASON,
    games: some ? 180 : 0,
    minimumGames: 5,
    players: (some ? PLAYERS.filter(player => player.playerId !== playerId).slice(0, 18) : []).map((player, index) => {
      const together = Math.max(0, 41 - index * 3 - random.between(0, 4))
      const against = random.between(index ? 0 : 5, 22)
      return {
        player,
        with: together ? expectedRecord(random, together) : null,
        against: against ? expectedRecord(random, against) : null,
        lastPlayedAt: now - (index + 1) * 2 * DAY,
      }
    }),
    pairs: some
      ? Array.from({ length: 9 }, () => ({
          leaderId: random.pick(own),
          partnerId: random.pick(LEADER_IDS),
          ...expectedRecord(random, random.between(5, 16)),
        }))
      : [],
    opponents: some
      ? random
          .shuffle(LEADER_IDS)
          .slice(0, 30)
          .map(leaderId => ({ leaderId, ...expectedRecord(random, random.between(5, 18)) }))
      : [],
  })
}

function matchPage(filter: { playerId?: string; leaderId?: string }): MatchPage {
  const items = allMatches().filter(match =>
    match.participants.some(
      player =>
        (!filter.playerId || player.playerId === filter.playerId) &&
        (!filter.leaderId || player.leaderId === filter.leaderId),
    ),
  )
  return { items: items.slice(0, PAGE), nextCursor: null, season: SEASON }
}

function playerLeader(playerId: string, leaderId: string): PlayerLeader | null {
  const fixture = PROFILE_FIXTURES[playerId]
  if (!fixture) return null
  const played = allMatches().flatMap(match =>
    match.participants.filter(player => player.playerId === playerId && player.leaderId === leaderId),
  )
  // The matches below the figures are the record, so the two agree.
  const wins = played.filter(player => player.placement === 1).length
  const record = {
    leaderId,
    games: played.length,
    wins,
    firstPlaceRate: played.length ? (wins / played.length) * 100 : null,
  }
  const changes = played
    .filter(player => player.rating.system === 'rp' && player.rating.before != null && player.rating.after != null)
    .map(player => player.rating.after! - player.rating.before!)
  const gained = changes.filter(change => change > 0).reduce((sum, change) => sum + change, 0)
  const lost = changes.filter(change => change < 0).reduce((sum, change) => sum - change, 0)
  const random = seeded(seedOf(`${playerId}:${leaderId}`))
  const populationPicks = random.between(180, 640)
  return {
    playType: 'all',
    player: fixture.profile.player,
    leaderId,
    season: SEASON,
    gameMode: 'all',
    record,
    aboveExpected: null,
    ratingContribution: { games: changes.length, gained, lost, net: gained - lost, ready: true },
    ranking: {
      adjustedRank: record.games >= 5 ? random.between(3, 60) : null,
      adjustedWinRate: record.firstPlaceRate,
      winRateRank: random.between(1, 80),
      gamesRank: random.between(1, 80),
      populationPicks,
      populationWins: Math.round(populationPicks * 0.42),
      minimumPlayerGames: 5,
      minimumPopulationPicks: 30,
      method: 'smoothed-record-rating-confidence-volume',
      ready: true,
    },
    analysis: { status: 'unavailable' },
  }
}

/**
 * The leader a player used most in the synthetic matches. The fixtures shuffle with random sort comparators, which
 * call the generator a different number of times in each engine, so links use `played` instead of naming a leader.
 */
export function mostPlayedLeader(playerId: string) {
  const counts = new Map<string, number>()
  const picks = allMatches().flatMap(match =>
    match.participants.filter(player => player.playerId === playerId && player.leaderId),
  )
  for (const player of picks) counts.set(player.leaderId!, (counts.get(player.leaderId!) ?? 0) + 1)
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null
}

/** Replaces `played` in the address with the player's most-played leader. */
function resolvePlayedLeader(playerId: string, path: (leaderId: string) => string) {
  const params = useParams()
  const navigate = useNavigate()
  onSettled(() => {
    const leaderId = params.leaderId === 'played' ? mostPlayedLeader(playerId) : null
    if (leaderId) navigate(path(leaderId), { replace: true, scroll: false })
  })
}

export function LeadersGallery() {
  const params = useParams()
  const [search] = useSearchParams()
  resolvePlayedLeader('p-ana', leaderId => `/leaders/${leaderId}${location.search}`)
  const scope = () => searchValue(search, 'scope', 'all')
  const state = (): { status: 'loading' | 'error' } | null =>
    search.state === 'loading' || search.state === 'error' ? { status: search.state } : null
  const sample = () => (params.leaderId ? matchPage({ leaderId: params.leaderId }) : null)
  return (
    <LeadersView
      statistics={state() ?? ready(leaderPage(scope()))}
      detail={
        params.leaderId
          ? (state() ?? ready(leaderDetail(params.leaderId, scope() as PublicLeaderScope)))
          : { status: 'idle' }
      }
      feed={state() ? { ...staticFeed([]), status: () => state()!.status } : staticFeed(sample()?.items ?? [])}
      retry={() => {}}
    />
  )
}

export function PlayersGallery() {
  return <PlayersView state={ready(matchPage({}))} />
}

export function PlayerLeaderGallery() {
  const params = useParams()
  resolvePlayedLeader(params.playerId!, leaderId => `/p/${params.playerId}/leaders/${leaderId}`)
  return (
    <PlayerLeaderView
      playerId={params.playerId!}
      leaderId={params.leaderId!}
      state={ready(playerLeader(params.playerId!, params.leaderId!))}
      feed={staticFeed(matchPage({ playerId: params.playerId, leaderId: params.leaderId }).items)}
    />
  )
}
