// Synthetic leaderboards and search results for the gallery. Every name, ID and number here is invented.
import type { LeaderboardReader } from '../client/LeaderboardsPage'
import type { PlayerIdentity, PublicRead } from '../client/public-data'
import type { SearchServices } from '../client/title-search'
import type {
  PublicLeaderboardMode,
  PublicLeaderboardPage,
  PublicLeaderboardRow,
} from '@civup/session/public-statistics'
import { getLeaders, redDeathLeaders } from '@civup/game'
import { ANA, findMatch, JAPANESE, LONG, MATCH_4V4, PLAYERS, RUSSIAN } from './fixtures'
import { HISTORY_SEASONS, seeded, seedOf } from './fixtures-stats'

const player = (playerId: string, displayName: string): PlayerIdentity => ({ playerId, displayName, avatarUrl: null })

const FIRST = ['Aldo', 'Bea', 'Cyrus', 'Dara', 'Emil', 'Faye', 'Gael', 'Hugo', 'Iris', 'Juno', 'Kian', 'Lena', 'Milo']
const SECOND = ['', 'Fox', 'Oak', 'Ash', 'Rex', 'Owl', 'Jet', 'Ivy', 'Sky', 'Moss', 'Reed', 'Wolf', 'Vale', 'Brook']
const generated = FIRST.flatMap(first =>
  SECOND.map(second => player(`p-gen-${first}-${second}`.toLowerCase(), second ? `${first} ${second}` : first)),
)
/** Fixture players lead the list so long, Japanese and Russian names show near the top. */
const pool = [...PLAYERS.filter(value => value.playerId !== ANA.playerId), ...generated]

const TIERS = [
  { tier: 'champion', label: 'Champion' },
  { tier: 'tier1', label: 'Elite' },
  { tier: 'tier2', label: 'Legion' },
  { tier: 'tier3', label: 'Gladiator' },
  { tier: 'tier4', label: 'Squire' },
  { tier: 'tier5', label: 'Pleb' },
] as const
/** Lowest RP of each tier below Champion, which is the top five Elite players. */
const FLOORS = { tier1: 2000, tier2: 1750, tier3: 1500, tier4: 1250, tier5: 0 } as const
const DIVISIONS = ['I', 'II', 'III']

/** Like the service: a Champion keeps the Elite tier and label, with the `champion` mark. */
function rankFor(rating: number, position: number) {
  const tier = (Object.keys(FLOORS) as (keyof typeof FLOORS)[]).find(key => rating >= FLOORS[key])!
  const name = TIERS.find(value => value.tier === tier)!.label
  if (tier === 'tier1') return { tier, label: name, divisionMinimum: FLOORS.tier1, champion: position <= 5 }
  const span = 250
  const bottom = tier === 'tier5' ? 1000 : FLOORS[tier]
  const step = Math.min(2, Math.max(0, Math.floor(((rating - bottom) / span) * 3)))
  return {
    tier,
    label: `${name} ${DIVISIONS[2 - step]}`,
    divisionMinimum: Math.round(bottom + (step * span) / 3),
    champion: false,
  }
}

interface LadderSpec {
  total: number
  /** Where Ana sits, or null when she has no position. */
  viewer: number | null
  ffa?: boolean
  distribution?: boolean
}

const LADDERS: Record<PublicLeaderboardMode, LadderSpec> = {
  'duel': { total: 182, viewer: 137, distribution: true },
  'duo': { total: 96, viewer: 21, distribution: true },
  'squad': { total: 64, viewer: null, distribution: true },
  'ffa': { total: 48, viewer: 12, ffa: true },
  'red-death': { total: 30, viewer: null },
}

function ladderRows(mode: PublicLeaderboardMode, season: number): PublicLeaderboardRow[] {
  const spec = LADDERS[mode]
  const random = seeded(seedOf(`${mode}:${season}`))
  const leaders = (mode === 'red-death' ? redDeathLeaders : getLeaders('live')).map(leader => leader.id)
  const others = random.shuffle(pool.slice(6)).slice(0, spec.total)
  const players = [...pool.slice(0, 6), ...others].slice(0, spec.total - (spec.viewer ? 1 : 0))
  if (spec.viewer) players.splice(spec.viewer - 1, 0, ANA)
  return players.map((identity, index) => {
    const position = index + 1
    const share = index / Math.max(1, spec.total - 1)
    const rating = Math.round(2380 - 1320 * share ** 0.85 - random.between(0, 6))
    const games = random.between(10, spec.ffa ? 90 : 180)
    const rate = spec.ffa ? 0.32 - 0.24 * share + random.random() * 0.06 : 0.66 - 0.3 * share + random.random() * 0.08
    const wins = Math.min(games, Math.round(games * rate))
    const picks = random.shuffle(leaders).slice(0, 3)
    const leaderGames = [Math.ceil(games * 0.4), Math.ceil(games * 0.2), Math.ceil(games * 0.1)]
    return {
      position,
      player: identity,
      rank: {
        mode,
        system: 'rp',
        rating,
        rank: position,
        games,
        wins,
        peak: null,
        averageEnemy: null,
        ...rankFor(rating, position),
      },
      leaders: picks.map((leaderId, slot) => ({
        leaderId,
        games: leaderGames[slot]!,
        wins: Math.round(leaderGames[slot]! * rate),
        firstPlaceRate: null,
      })),
    }
  })
}

export type LadderState = 'ready' | 'loading' | 'error' | 'not-ready' | 'empty'

/** Reads the gallery's ladders the same way the page reads the service. */
export function fixtureLeaderboardReader(state: () => LadderState): LeaderboardReader {
  return async (path, signal): Promise<PublicRead<PublicLeaderboardPage>> => {
    const value = state()
    if (value === 'loading') return new Promise(() => {})
    if (value === 'error') return { status: 'error' }
    const url = new URL(path, 'http://gallery')
    const mode = url.pathname.split('/').pop() as PublicLeaderboardMode
    const seasonQuery = url.searchParams.get('season')
    const season = HISTORY_SEASONS.find(entry => String(entry.number) === seasonQuery) ?? HISTORY_SEASONS[0]
    const current = season === HISTORY_SEASONS[0]
    const limit = Number(url.searchParams.get('limit') ?? 50)
    const focusId = url.searchParams.get('player')
    if (signal.aborted) return { status: 'error' }
    const legacy = season.system === 'legacy'
    const rows = value === 'ready' ? ladderRows(mode, season.number) : []
    const shown = legacy ? rows.map(row => ({ ...row, rank: { ...row.rank, system: 'legacy' as const } })) : rows
    const focus = focusId ? shown.find(row => row.player.playerId === focusId) : undefined
    const offset = focus
      ? Math.floor((focus.position - 1) / limit) * limit
      : Number(url.searchParams.get('offset') ?? 0)
    const distribution =
      LADDERS[mode]?.distribution && !legacy
        ? TIERS.map(tier => ({
            tier: tier.tier,
            // The service sends no name for Champion; the page uses its own.
            label: tier.tier === 'champion' ? null : tier.label,
            divisionMinimum: null,
            players: shown.filter(row => (row.rank.champion ? 'champion' : row.rank.tier) === tier.tier).length,
          })).filter(tier => tier.players > 0)
        : null
    return {
      status: 'ready',
      data: {
        mode,
        season: {
          selection: current ? 'current' : season.number,
          id: season.id,
          number: season.number,
          label: season.label,
        },
        system: legacy ? 'legacy' : 'rp',
        ready: value !== 'not-ready',
        total: shown.length,
        minimumGames: 10,
        distribution: value === 'ready' ? distribution : null,
        updatedAt: current ? Date.now() - 7 * 60_000 : null,
        offset,
        items: focusId && !focus ? [] : shown.slice(offset, offset + limit),
        nextOffset: offset + limit < shown.length ? offset + limit : null,
        focus: focus ? { playerId: focus.player.playerId, position: focus.position } : null,
      },
    }
  }
}

const SEARCH_ONLY = [
  player('p-selene', 'Selene'),
  player('p-sebastian', 'Sebastian Alexander Montgomery-Fairweather'),
  player('p-sergio', 'Sergio'),
]
const SOCIAL = [
  { playerId: 'p-selene', username: 'selene', displayName: 'Selene', avatarUrl: null },
  { playerId: JAPANESE.playerId, username: 'sei_sakura', displayName: JAPANESE.displayName, avatarUrl: null },
  { playerId: RUSSIAN.playerId, username: 'sergei.volkova', displayName: RUSSIAN.displayName, avatarUrl: null },
  { playerId: LONG.playerId, username: 'bart_fw', displayName: LONG.displayName, avatarUrl: null },
]

export const fixtureSearchServices: SearchServices = {
  players: async query =>
    [...PLAYERS, ...generated, ...SEARCH_ONLY]
      .filter(value => value.displayName.toLocaleLowerCase().startsWith(query.toLocaleLowerCase()))
      .sort((a, b) => a.displayName.localeCompare(b.displayName))
      .slice(0, 8),
  socialPlayers: async query =>
    SOCIAL.filter(value => value.username.startsWith(query.toLocaleLowerCase())).slice(0, 8),
  match: async id => {
    const known = findMatch(id)
    return { status: 'ready', data: known ?? { ...MATCH_4V4, id } }
  },
  identities: async ids => [...PLAYERS, ...generated, ...SEARCH_ONLY].filter(value => ids.includes(value.playerId)),
}
