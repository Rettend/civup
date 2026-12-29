// Synthetic scouting cards for the lobby, draft and match gallery pages. Every name and number is invented.
import type { PlayerIdentity } from '../client/public-data'
import type { Scouting } from '../client/scouting'
import type { PublicLeaderboardMode, PublicPlayerSummary, PublicPlayerTag } from '@civup/session/public-statistics'
import { getLeaders } from '@civup/game'
import { rankFor, seeded, seedOf } from './fixtures-stats'

const NOW = Date.UTC(2026, 10, 18, 20, 30)
const SEASON = { selection: 'current' as const, id: 'season-4', number: 4, label: 'Season 4' }
const leaderIds = getLeaders('live').map(leader => leader.id)

const player = (playerId: string, displayName: string): PlayerIdentity => ({ playerId, displayName, avatarUrl: null })

interface CardInput {
  games: number
  winRate: number
  rating?: number
  /** The ladder hides RP, so the card has a record but no rank. */
  hidden?: boolean
  tags?: (leaderId: string) => PublicPlayerTag[]
}

function card(identity: PlayerIdentity, ladder: PublicLeaderboardMode, input: CardInput): PublicPlayerSummary {
  const { random, between, shuffle } = seeded(seedOf(identity.playerId))
  const wins = Math.round(input.games * input.winRate)
  const leaders = shuffle(leaderIds).slice(0, Math.min(3, input.games))
  let left = input.games
  const leaderRecords = leaders.map((leaderId, index) => {
    const games = index === leaders.length - 1 ? Math.min(left, between(1, 6)) : Math.max(1, Math.round(left * 0.45))
    left -= games
    return { leaderId, games, wins: Math.round(games * input.winRate), firstPlaceRate: null }
  })
  const rating = input.rating ?? 0
  return {
    player: identity,
    rank:
      input.hidden || !input.rating
        ? null
        : {
            mode: ladder,
            system: 'rp',
            rating,
            ...rankFor(rating),
            rank: null,
            champion: false,
            games: input.games,
            wins,
            peak: null,
            averageEnemy: null,
          },
    record: { games: input.games, wins },
    recent: Array.from({ length: Math.min(10, input.games) }, (_, index) => ({
      matchId: `m-${identity.playerId}-${index}`,
      at: NOW - index * 86_400_000,
      mode: ladder,
      leaderId: leaders[index % Math.max(1, leaders.length)] ?? null,
      result: random() < input.winRate ? 'win' : 'loss',
      placement: null,
      ratingChange: null,
    })),
    leaders: leaderRecords.filter(record => record.games > 0),
    tags: input.tags?.(leaders[0]!) ?? [],
  }
}

const main = (leaderId: string): PublicPlayerTag[] => [{ id: 'main', values: { leaderId, games: 14 }, sample: null }]

export const SQUAD_PLAYERS = [
  {
    ...player('sc-ada', 'Ada'),
    team: 0,
    input: {
      games: 42,
      winRate: 0.62,
      rating: 1640,
      tags: (id: string) => [{ id: 'top-10', values: { position: 3 }, sample: null }, ...main(id)],
    },
  },
  {
    ...player('sc-long', 'Bartholomew Maximilian Featherstonehaugh-Worthington'),
    team: 0,
    input: { games: 17, winRate: 0.47, rating: 1180 },
  },
  {
    ...player('sc-cy', 'Cy'),
    team: 0,
    input: {
      games: 25,
      winRate: 0.56,
      hidden: true,
      tags: () => [{ id: 'hot-streak', values: { games: 4 }, sample: null }],
    },
  },
  { ...player('sc-new', 'Nell'), team: 0, input: { games: 0, winRate: 0 } },
  {
    ...player('sc-dov', 'Dov'),
    team: 1,
    input: {
      games: 63,
      winRate: 0.54,
      rating: 1420,
      tags: (id: string) => [...main(id), { id: 'back-after-break', values: { days: 41 }, sample: null }],
    },
  },
  {
    ...player('sc-long-2', 'Wilhelmina Konstantinopolous-Abernathy'),
    team: 1,
    input: {
      games: 9,
      winRate: 0.33,
      rating: 940,
      tags: () => [{ id: 'new-to-ranked', values: { games: 9 }, sample: null }],
    },
  },
  {
    ...player('sc-eli', 'Eli'),
    team: 1,
    input: {
      games: 31,
      winRate: 0.48,
      rating: 1260,
      tags: () => [{ id: 'cold-streak', values: { games: 3 }, sample: null }],
    },
  },
  { ...player('sc-ja', 'さくら・たかはし'), team: 1, input: { games: 12, winRate: 0.58, rating: 1330 } },
] satisfies (PlayerIdentity & { team: number; input: CardInput })[]

const FFA_NAMES = [
  'Ada',
  'Nell',
  'Bartholomew Maximilian Featherstonehaugh-Worthington',
  'Cy',
  'Dov',
  'Eli',
  'Fen',
  'Gil',
  'Анастасия Волкова',
  'xX_ProbablyTheBestScoutInTheWholeServer_Xx',
  'Ivy',
  'Jun',
]
export const FFA_PLAYERS = FFA_NAMES.map((name, index) => ({
  ...player(`sc-ffa-${index + 1}`, name),
  team: null,
  input:
    name === 'Nell'
      ? { games: 0, winRate: 0 }
      : name === 'Cy'
        ? { games: 14, winRate: 0.29, hidden: true }
        : {
            games: 8 + ((index * 7) % 40),
            winRate: 0.12 + ((index * 5) % 13) / 40,
            rating: 900 + ((index * 131) % 900),
            tags: index % 3 === 0 ? main : undefined,
          },
}))

/** A loaded roster: everyone with games has a card; players without games are left out, as the read does. */
export function fixtureScouting(
  players: readonly (PlayerIdentity & { input: CardInput })[],
  ladder: PublicLeaderboardMode,
  status: 'ready' | 'loading' = 'ready',
): Scouting {
  const cards = new Map(
    players.filter(value => value.input.games > 0).map(value => [value.playerId, card(value, ladder, value.input)]),
  )
  return {
    ladder: () => ladder,
    status: () => status,
    season: () => SEASON,
    card: playerId => (status === 'ready' ? (cards.get(playerId) ?? null) : null),
    checked: () => status === 'ready',
  }
}
