import type { HomeFriend, HomeSession } from '../client/HomePage'
import type { ProfileExtras } from '../client/ProfilePage'
import type { PlayerIdentity, PublicMatch } from '../client/public-data'
// Synthetic gallery data. Every name, ID and number here is invented.
import type { MatchExtras, PlayerSummary } from '../components/stats/context'
import type {
  ProfileData,
  ProfileRating,
  PublicLeaderboardMode,
  RatingHistoryRead,
} from '../components/stats/profile-data'
import type { AnalysisOptions } from './fixtures-stats'
import type { SessionDiscoveryEntry } from '@civup/session'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import { getLeaders, redDeathLeaders } from '@civup/game'
import { homeSession } from '../client/HomePage'
import {
  fakeAnalysis,
  HISTORY_SEASONS,
  ownAverage,
  PLAY_STYLES,
  PLAYER_TAGS,
  rankFor,
  ratingHistories,
  seedOf,
  trophies,
  withBuilds,
} from './fixtures-stats'

const NOW = Date.UTC(2026, 10, 18, 20, 30)
const HOUR = 3_600_000
const DAY = 24 * HOUR

let seed = 17
function random() {
  seed = (seed * 16807) % 2147483647
  return (seed - 1) / 2147483646
}
const pick = <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!
const between = (min: number, max: number) => Math.round(min + random() * (max - min))

const player = (playerId: string, displayName: string): PlayerIdentity => ({ playerId, displayName, avatarUrl: null })

export const ANA = player('p-ana', 'Ana')
export const NEWCOMER = player('p-new', 'Nell')
export const VETERAN = player('p-veteran', 'Vera')
export const LONG = player('p-long', 'Bartholomew Maximilian Featherstonehaugh-Worthington')
export const JAPANESE = player('p-ja', 'さくら・たかはし')
export const RUSSIAN = player('p-ru', 'Анастасия Волкова')

const BOB = player('p-bob', 'Bob')
const CAROL = player('p-carol', 'Carol')
const DAN = player('p-dan', 'Dan')
const EVE = player('p-eve', 'Eve')
const FINN = player('p-finn', 'Finn')
const GUS = player('p-gus', 'Gus')
const HANA = player('p-hana', 'Hana')
const IVO = player('p-ivo', 'Ivo')
const JO = player('p-jo', 'Jo')
const KAI = player('p-kai', 'Kai')
const LIA = player('p-lia', 'Lia')
const MAX = player('p-max', 'Max')
const others = [
  BOB,
  CAROL,
  DAN,
  EVE,
  FINN,
  GUS,
  HANA,
  IVO,
  JO,
  KAI,
  LIA,
  MAX,
  player('p-nia', 'Nia'),
  player('p-oli', 'Oli'),
]
const LONG_2 = player('p-long-2', 'Wilhelmina Konstantinopolous-Abernathy')
const LONG_3 = player('p-long-3', 'Sir Reginald the Unexpectedly Persistent')
const LONG_4 = player('p-long-4', 'xX_ProbablyTheBestScoutInTheWholeServer_Xx')
const longNames = [LONG_2, LONG_3, LONG_4]
const japanese = [player('p-ja-2', 'はると'), player('p-ja-3', '山田たろう'), player('p-ja-4', 'ゆいちゃん')]
const russian = [player('p-ru-2', 'Борис'), player('p-ru-3', 'Дмитрий Соколов'), player('p-ru-4', 'Ёлка')]

export const PLAYERS = [
  ANA,
  NEWCOMER,
  VETERAN,
  LONG,
  JAPANESE,
  RUSSIAN,
  ...others,
  ...longNames,
  ...japanese,
  ...russian,
]

const leaders = getLeaders('live')
const leaderIds = leaders.map(leader => leader.id)
const MAPS = [
  ['standard', 'pangaea-ultima'],
  ['standard', 'seven-seas'],
  ['standard', 'rich-highlands'],
  ['standard', 'lakes'],
  ['east-vs-west', 'continents'],
  ['standard', 'tilted-axis'],
] as const

interface MatchInput {
  id: string
  mode: '1v1' | '2v2' | '3v3' | '4v4' | 'ffa'
  players: PlayerIdentity[]
  /** Team that won, or placements in player order for FFA. */
  winner?: number
  placements?: number[]
  completedAt: number
  playType?: 'normal' | 'ranked' | null
  ruleset?: 'standard' | 'red-death'
  legacy?: boolean
  pendingRatings?: boolean
  leaders?: string[]
  settings?: boolean
  draft?: boolean
}

export function makeMatch(input: MatchInput): PublicMatch {
  const ffa = input.mode === 'ffa'
  const size = input.players.length
  const pool = input.ruleset === 'red-death' ? redDeathLeaders.map(value => value.id) : leaderIds
  const chosen = input.leaders ?? input.players.map(() => pick(pool))
  const bans = input.ruleset === 'red-death' ? [] : Array.from({ length: ffa ? 6 : size }, () => pick(leaderIds))
  const map = pick(MAPS)
  const participants = input.players.map((value, index) => {
    const team = ffa ? null : index % 2
    const placement = ffa ? (input.placements?.[index] ?? index + 1) : team === (input.winner ?? 0) ? 1 : 2
    const before = between(700, 1450)
    const won = placement === 1 || (ffa && placement <= size / 2)
    const delta = input.legacy ? (won ? between(8, 24) : -between(8, 24)) : won ? between(9, 32) : -between(6, 28)
    return {
      ...value,
      leaderId: chosen[index] ?? null,
      team,
      placement,
      rating: {
        system: input.legacy ? ('legacy' as const) : ('rp' as const),
        before,
        after: before + delta,
        delta,
        ready: !input.pendingRatings,
      },
      build: null,
    }
  })
  return {
    id: input.id,
    gameMode: input.mode,
    modeLabel: input.mode === 'ffa' ? `FFA ${size}` : input.mode,
    seasonId: 'season-4',
    createdAt: input.completedAt - between(2, 4) * HOUR,
    completedAt: input.completedAt,
    legacy: !!input.legacy,
    tournament: false,
    playType: input.playType === undefined ? 'ranked' : input.playType,
    ruleset: input.ruleset ?? 'standard',
    gameSettings:
      input.settings === false
        ? null
        : {
            schemaVersion: 1,
            policyVersion: 1,
            revision: 3,
            playType: input.playType ?? 'ranked',
            ruleset: input.ruleset ?? 'standard',
            values: {
              mapType: map[0],
              mapScript: map[1],
              mapSize: ffa ? 'standard' : 'small',
              speed: 'online',
              startingEra: 'ancient',
              barbarians: false,
              scienceVictory: true,
              cultureVictory: false,
              dominationVictory: true,
              religiousVictory: false,
              diplomaticVictory: false,
              scoreVictory: false,
              cityStateCount: ffa ? 12 : 8,
            },
          },
    resolvedMap: { mapType: map[0], mapScript: map[1], mapId: null, source: 'vote' },
    draft:
      input.draft === false
        ? null
        : {
            formatId: 'standard',
            bans: bans.map((leaderId, step) => ({ leaderId, playerId: input.players[step % size]!.playerId, step })),
            picks: participants.map((value, index) => ({
              leaderId: value.leaderId!,
              playerId: value.playerId,
              step: bans.length + index,
            })),
          },
    leaderDataVersion: 'live',
    participants,
    analysis: { status: 'unavailable' },
  }
}

const matches = new Map<string, PublicMatch>()
const extras = new Map<string, MatchExtras>()
const analyses = new Map<string, PublicGameAnalysis>()
const add = (match: PublicMatch, extra?: MatchExtras) => {
  matches.set(match.id, match)
  if (extra) extras.set(match.id, extra)
  return match
}

/** A recorded match: its analysis, and builds and keywords on its players. */
function record(match: PublicMatch, options: Omit<AnalysisOptions, 'seed'>, extra?: MatchExtras) {
  const report = fakeAnalysis(match, { ...options, seed: seedOf(match.id) })
  analyses.set(match.id, report)
  return add(withBuilds(match, report), { turns: options.turns, recording: true, ...extra })
}

/** Each player's rank after the match, from their rating after it. */
const ranksAfter = (match: PublicMatch) =>
  Object.fromEntries(
    match.participants.flatMap(value =>
      value.rating.system === 'rp' && value.rating.after != null ? [[value.playerId, rankFor(value.rating.after)]] : [],
    ),
  )

/** Recent matches for one player, newest first, mixing modes, results and map types. */
function history(owner: PlayerIdentity, count: number, pool: PlayerIdentity[], prefix: string) {
  return Array.from({ length: count }, (_, index) => {
    const mode = pick(['1v1', '2v2', '2v2', '4v4', 'ffa'] as const)
    const size = mode === '1v1' ? 2 : mode === '2v2' ? 4 : mode === '4v4' ? 8 : between(6, 10)
    const rest = [...pool].sort(() => random() - 0.5).slice(0, size - 1)
    const players = [owner, ...rest]
    const placements =
      mode === 'ffa' ? [...Array(size).keys()].map(value => value + 1).sort(() => random() - 0.5) : undefined
    const match = makeMatch({
      id: `${prefix}-${index + 1}`,
      mode,
      players,
      winner: random() < 0.58 ? 0 : 1,
      placements,
      completedAt: NOW - index * between(5, 30) * HOUR - between(0, 50) * 60_000,
      playType: index % 5 === 3 ? 'normal' : 'ranked',
      legacy: index >= count - 2 && count > 12,
    })
    const turns = between(90, 260)
    const extra = { turns, durationMinutes: Math.round(turns * 1.1), rankAfter: ranksAfter(match) }
    // Every third match has a recording.
    return index % 3 === 0 ? record(match, { turns }, extra) : add(match, extra)
  })
}

export const ANA_MATCHES = history(ANA, 20, others, 'm-ana')
export const VETERAN_MATCHES = history(VETERAN, 20, others, 'm-vera')
export const LONG_MATCHES = history(LONG, 8, [...longNames, BOB, CAROL, DAN, EVE, FINN, GUS, HANA], 'm-long')
export const JAPANESE_MATCHES = history(JAPANESE, 8, [...japanese, BOB, CAROL, DAN, EVE, FINN, GUS, HANA], 'm-ja')
export const RUSSIAN_MATCHES = history(RUSSIAN, 8, [...russian, BOB, CAROL, DAN, EVE, FINN, GUS, HANA], 'm-ru')

const team8 = [ANA, BOB, CAROL, DAN, EVE, FINN, GUS, HANA]

export const MATCH_4V4 = add(
  makeMatch({ id: 'm-4v4', mode: '4v4', players: team8, winner: 0, completedAt: NOW - 3 * HOUR }),
)
const analysed4v4 = makeMatch({
  id: 'm-4v4-analysis',
  mode: '4v4',
  players: team8,
  winner: 1,
  completedAt: NOW - 26 * HOUR,
})
export const MATCH_4V4_ANALYSIS = record(
  analysed4v4,
  { turns: 214, gaps: [{ fromTurn: 131, toTurn: 134 }], cultureLeader: ANA.playerId },
  { durationMinutes: 236, rankAfter: ranksAfter(analysed4v4) },
)
extras.get(MATCH_4V4_ANALYSIS.id)!.ownAverages = {
  [ANA.playerId]: ownAverage(analyses.get(MATCH_4V4_ANALYSIS.id)!, ANA.playerId, 14)!,
}
const ffaPlayers = [ANA, BOB, CAROL, DAN, EVE, FINN, GUS, HANA, IVO, JO, KAI, LIA]
export const MATCH_FFA12 = record(
  makeMatch({
    id: 'm-ffa12',
    mode: 'ffa',
    players: ffaPlayers,
    placements: [3, 1, 7, 2, 12, 5, 9, 4, 11, 6, 10, 8],
    completedAt: NOW - 2 * DAY,
  }),
  { turns: 187 },
  { durationMinutes: 205 },
)
export const MATCH_DUEL = add(
  makeMatch({ id: 'm-duel', mode: '1v1', players: [ANA, MAX], winner: 0, completedAt: NOW - 4 * DAY }),
  { turns: 142, durationMinutes: 128, recording: true },
)
export const MATCH_CHANGED = add(
  makeMatch({ id: 'm-changed', mode: '2v2', players: [ANA, BOB, CAROL, DAN], winner: 1, completedAt: NOW - 6 * DAY }),
)
export const MATCH_LEGACY = add(
  makeMatch({
    id: 'm-legacy',
    mode: '2v2',
    players: [ANA, EVE, FINN, GUS],
    winner: 0,
    completedAt: NOW - 220 * DAY,
    legacy: true,
    playType: null,
    settings: false,
    draft: false,
  }),
)
export const MATCH_RED_DEATH = add(
  makeMatch({
    id: 'm-red-death',
    mode: 'ffa',
    players: [ANA, BOB, CAROL, DAN, EVE, FINN],
    placements: [1, 4, 2, 6, 3, 5],
    completedAt: NOW - 9 * DAY,
    ruleset: 'red-death',
    playType: 'normal',
  }),
)
export const MATCH_LONG = add(
  makeMatch({
    id: 'm-long-names',
    mode: '2v2',
    players: [LONG, LONG_2, LONG_3, LONG_4],
    winner: 0,
    completedAt: NOW - 5 * HOUR,
  }),
)

export const MATCH_FIXTURES = [
  ['m-4v4', '4v4, not recorded'],
  ['m-4v4-analysis', '4v4, recorded'],
  ['m-ffa12', 'FFA, 12 players, recorded'],
  ['m-duel', '1v1'],
  ['m-changed', 'Result changed'],
  ['m-legacy', 'Before RP'],
  ['m-red-death', 'Red Death'],
  ['m-long-names', 'Long names'],
] as const

export const BOB_PLAYER = BOB
export const findMatch = (id: string) => matches.get(id) ?? null
export const matchesFor = (playerId: string) =>
  [...matches.values()]
    .filter(match => match.participants.some(value => value.playerId === playerId))
    .sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
export const allMatches = () => [...matches.values()].sort((a, b) => (b.completedAt ?? 0) - (a.completedAt ?? 0))
export const matchExtras = (id: string) => extras.get(id) ?? null
export const analysisFor = (id: string) => analyses.get(id) ?? null

/** One ladder. Tier and label come from the RP, as on a real profile; without games the ladder is unranked. */
const rating = (
  mode: PublicLeaderboardMode,
  value: number,
  games: number,
  wins: number,
  rank: number | null,
  more: Partial<Pick<ProfileRating, 'peak' | 'averageEnemy' | 'champion'>> = {},
): ProfileRating => ({
  mode,
  system: 'rp',
  rating: value,
  games,
  wins,
  rank,
  champion: false,
  ...(games ? rankFor(value) : { tier: null, divisionMinimum: null, label: null }),
  peak: null,
  averageEnemy: null,
  ...more,
})
const peak = (value: number, matchId: string, daysAgo: number) => ({
  rating: value,
  matchId,
  at: NOW - daysAgo * DAY,
})
const enemy = (value: number, games: number) => ({ ...rankFor(value), rating: value, games })

function profile(
  owner: PlayerIdentity,
  ratings: ProfileRating[],
  leaderRecords: [string, number, number][],
  more: Partial<ProfileData> = {},
): ProfileData {
  const games = ratings.reduce((sum, row) => sum + row.games, 0)
  const wins = ratings.reduce((sum, row) => sum + row.wins, 0)
  return {
    playType: 'all',
    player: owner,
    season: { selection: 'current', id: 'season-4', number: 4, label: 'Season 4' },
    ratingSeason: { id: 'season-4', number: 4, label: 'Season 4' },
    record: { games, wins, firstPlaceRate: games ? (wins / games) * 100 : null },
    ratings,
    overall: {
      tier: ratings[0]?.tier ?? null,
      divisionMinimum: ratings[0]?.divisionMinimum ?? null,
      label: ratings[0]?.label ?? null,
    },
    ratingsReady: true,
    rankingsReady: true,
    leaders: leaderRecords.map(([leaderId, count, won]) => ({
      leaderId,
      games: count,
      wins: won,
      firstPlaceRate: count ? (won / count) * 100 : null,
    })),
    recent: { games: 0, wins: 0, ratingChange: null, streak: null, results: [], leaders: [] },
    lastPlayedAt: null,
    summaryUpdatedAt: null,
    tags: [],
    trophies: [],
    analysis: { status: 'unavailable' },
    ...more,
  }
}

const leaderRows = (count: number, scale: number): [string, number, number][] =>
  leaderIds
    .slice(5, 5 + count)
    .map((id, index): [string, number, number] => {
      const games = Math.max(1, Math.round((scale * (count - index)) / count) + between(0, 3))
      return [id, games, Math.round(games * (0.35 + random() * 0.3))]
    })
    .sort((a, b) => b[1] - a[1])

/** Rating history for every played ladder, linking its newest games to `list`. */
const histories = (
  owner: PlayerIdentity,
  ratings: ProfileRating[],
  played: [string, number, number][],
  list: PublicMatch[],
) =>
  ratingHistories({
    player: owner,
    modes: ratings
      .filter(row => row.games > 0)
      .map(row => ({ mode: row.mode as PublicLeaderboardMode, current: row.rating ?? 0, games: row.games })),
    leaders: played.map(([leaderId]) => leaderId),
    matchIds: list.map(match => match.id),
    now: NOW,
    seed: seedOf(owner.playerId),
  })
/** The fixtures' history as a ready read, the way the real page's read answers. */
const historyRead =
  (history: ReturnType<typeof histories>): RatingHistoryRead =>
  query =>
  () => {
    const data = history(query())
    return data ? { status: 'ready', data } : { status: 'missing' }
  }
const SEASONS = HISTORY_SEASONS.map(season => ({ id: season.id, label: season.label }))

export interface ProfileFixture {
  profile: ProfileData
  matches: PublicMatch[]
  hasMore?: boolean
  extras?: ProfileExtras
}

const anaLeaders = leaderRows(11, 18)
const anaRatings = [
  rating('duel', 1162, 48, 27, 37, { peak: peak(1214, ANA_MATCHES[6]!.id, 9), averageEnemy: enemy(1108, 48) }),
  rating('duo', 1268, 31, 19, 12, { peak: peak(1305, ANA_MATCHES[3]!.id, 5), averageEnemy: enemy(1231, 31) }),
  rating('squad', 1048, 14, 8, 21),
  rating('ffa', 846, 22, 5, 88),
  rating('red-death', 750, 0, 0, null),
]
export const ANA_HISTORY = histories(ANA, anaRatings, anaLeaders, ANA_MATCHES)
const veteranLeaders = leaderRows(42, 140)
const veteranRatings = [
  rating('duel', 2214, 1214, 742, 1, {
    champion: true,
    peak: peak(2260, VETERAN_MATCHES[2]!.id, 3),
    averageEnemy: enemy(1985, 1214),
  }),
  rating('duo', 2051, 520, 318, 3, { averageEnemy: enemy(1840, 520) }),
  rating('squad', 1462, 151, 87, 6),
  rating('ffa', 1344, 266, 61, 9),
  rating('red-death', 948, 18, 4, 40),
]

export const PROFILE_FIXTURES: Record<string, ProfileFixture> = {
  'p-ana': {
    profile: profile(ANA, anaRatings, anaLeaders, {
      recent: {
        games: 20,
        wins: 12,
        ratingChange: 64,
        streak: { result: 'win', count: 3 },
        results: [],
        leaders: anaLeaders.slice(0, 3).map(([leaderId]) => ({ leaderId, games: 4, wins: 3, firstPlaceRate: 75 })),
      },
      tags: PLAYER_TAGS.regular(anaLeaders[0]![0], anaLeaders[0]![1]),
      playStyle: PLAY_STYLES.regular,
      trophies: trophies(NOW, [['Autumn League 2026', 3, 34]]),
      lastPlayedAt: ANA_MATCHES[0]!.completedAt,
    }),
    matches: ANA_MATCHES,
    hasMore: true,
    extras: {
      username: 'ana_builds',
      pastSeasons: [
        { season: 'Season 3', mode: 'duo', ...rankFor(1440), rating: 1440 },
        { season: 'Season 3', mode: 'duel', ...rankFor(1215), rating: 1215 },
        { season: 'Season 3', mode: 'squad', ...rankFor(990), rating: 990 },
      ],
      seasons: SEASONS,
      ratingHistory: historyRead(ANA_HISTORY),
    },
  },
  'p-new': {
    profile: profile(NEWCOMER, [rating('duel', 750, 0, 0, null), rating('duo', 750, 0, 0, null)], []),
    matches: [],
  },
  'p-veteran': {
    profile: profile(VETERAN, veteranRatings, veteranLeaders, {
      tags: PLAYER_TAGS.veteran(veteranLeaders[0]![0], veteranLeaders[0]![1]),
      playStyle: PLAY_STYLES.veteran,
      trophies: trophies(NOW, [
        ['Winter Cup 2025', 1, 300],
        ['Spring Open 2026', 2, 210],
        ['Summer Team Invitational 2026', 3, 130, 'https://example.com/summer-team-invitational-2026'],
        ['Autumn League 2026', 5, 34],
      ]),
    }),
    matches: VETERAN_MATCHES,
    hasMore: true,
    extras: {
      username: 'vera',
      seasons: SEASONS,
      ratingHistory: historyRead(histories(VETERAN, veteranRatings, veteranLeaders, VETERAN_MATCHES)),
    },
  },
  'p-long': {
    profile: profile(LONG, [rating('duo', 652, 8, 3, 140)], leaderRows(4, 3), { tags: PLAYER_TAGS.returning }),
    matches: LONG_MATCHES,
    extras: { username: 'bartholomew_maximilian_featherstonehaugh' },
  },
  'p-ja': {
    profile: profile(JAPANESE, [rating('duel', 962, 12, 7, 52)], leaderRows(5, 4), {
      tags: PLAYER_TAGS.explorer,
      playStyle: PLAY_STYLES.partial,
    }),
    matches: JAPANESE_MATCHES,
  },
  'p-ru': {
    profile: profile(RUSSIAN, [rating('duo', 520, 15, 4, 210), rating('ffa', 744, 6, 1, 160)], leaderRows(6, 3), {
      tags: PLAYER_TAGS.struggling,
    }),
    matches: RUSSIAN_MATCHES,
  },
}

export const PROFILE_STATES = [
  ['p-ana', 'Regular'],
  ['p-new', 'New player'],
  ['p-veteran', '2,000 games'],
  ['p-long', 'Long names'],
  ['p-ja', 'Japanese names'],
  ['p-ru', 'Russian names'],
] as const

export function summary(playerId: string): PlayerSummary | null {
  const known = PROFILE_FIXTURES[playerId]
  const ratings = known?.profile.ratings.filter(row => row.games > 0)
  if (known && !ratings?.length) return null
  const fallback = 1020 + (playerId.length % 7) * 23
  return {
    username: known?.extras?.username ?? playerId.replace(/^p-/, ''),
    ranks: ratings?.length
      ? ratings.slice(0, 3).map(row => ({ mode: row.mode, tier: row.tier, label: row.label, rating: row.rating }))
      : [{ mode: 'duo', ...rankFor(fallback), rating: fallback }],
    recent: Array.from({ length: 10 }, (_, index) => ((playerId.length + index) % 3 ? 'win' : 'loss')),
    leaders: leaderIds.slice(playerId.length % 20, (playerId.length % 20) + 3).map((leaderId, index) => ({
      leaderId,
      games: 14 - index * 4,
      wins: 8 - index * 2,
    })),
    tags: known?.profile.tags,
  }
}

function homeLobby(
  sessionId: string,
  mode: SessionDiscoveryEntry['mode'],
  targetSize: number,
  players: PlayerIdentity[],
  gameSettings?: { playType: 'normal' | 'ranked'; ruleset?: 'standard' | 'red-death' },
): HomeSession {
  return homeSession(
    {
      sessionId,
      matchId: null,
      phase: 'open',
      mode,
      hostId: players[0]!.playerId,
      version: 1,
      participantCount: players.length,
      targetSize,
      closed: false,
      ...(gameSettings
        ? {
            gameSettings: {
              schemaVersion: 1,
              policyVersion: 1,
              revision: 1,
              ruleset: 'standard',
              values: {},
              ...gameSettings,
            },
          }
        : {}),
      createdAt: 1,
      updatedAt: 1,
      players: players.map((identity, slotIndex) => ({ ...identity, slotIndex })),
    },
    ANA.playerId,
  )
}

export const HOME_LOBBIES: HomeSession[] = [
  homeLobby('l-1', '3v3', 6, [BOB, CAROL, DAN, EVE, JAPANESE], { playType: 'ranked' }),
  homeLobby('l-2', 'ffa', 8, [CAROL, DAN, EVE, BOB, JAPANESE], { playType: 'normal' }),
  homeLobby('l-3', '4v4', 8, [DAN, EVE, CAROL, BOB, JAPANESE], { playType: 'normal' }),
]

export const HOME_FRIENDS: HomeFriend[] = [
  { player: BOB, state: 'in_game', sessionId: 'm-4v4' },
  { player: CAROL, state: 'drafting', sessionId: 'l-2' },
  { player: DAN, state: 'in_lobby', sessionId: 'l-1' },
  { player: EVE, state: 'online', sessionId: null },
  { player: JAPANESE, state: 'online', sessionId: null },
]

export const GALLERY_ACCOUNT = {
  accountId: 'gallery-account',
  playerId: ANA.playerId,
  discordId: 'gallery-discord',
  displayName: ANA.displayName,
  avatarUrl: null,
  steamId: null,
  isModerator: true,
}

/** Results screen. Ana's RP before and after is fixed, so each case lands in a known division. */
function anaRated(match: PublicMatch, before: number, after: number, ready = true): PublicMatch {
  return {
    ...match,
    participants: match.participants.map(value =>
      value.playerId === ANA.playerId
        ? { ...value, rating: { ...value.rating, before, after, delta: after - before, ready } }
        : value,
    ),
  }
}

export interface ResultsFixture {
  match: PublicMatch
  profile: ProfileData
  /** Ana's rank on the match's ladder before the result, as the lobby saw it. */
  before: { ladder: PublicLeaderboardMode; tier: string | null; label: string | null } | null
}

function resultsFixture(match: PublicMatch, ladder: PublicLeaderboardMode, before: number, after: number) {
  const rank = rankFor(before)
  return {
    match,
    profile: profile(ANA, [rating(ladder, after, 30, 17, 40)], []),
    before: { ladder, tier: rank.tier, label: rank.label },
  }
}

const recent = (minutes: number) => NOW - minutes * 60_000

export const RESULTS_FIXTURES: Record<string, ResultsFixture> = {
  'r-duel': resultsFixture(
    add(
      anaRated(
        makeMatch({ id: 'r-duel', mode: '1v1', players: [ANA, MAX], winner: 0, completedAt: recent(3) }),
        1146,
        1171,
      ),
      { turns: 131, durationMinutes: 118 },
    ),
    'duel',
    1146,
    1171,
  ),
  'r-4v4': resultsFixture(
    add(
      anaRated(makeMatch({ id: 'r-4v4', mode: '4v4', players: team8, winner: 1, completedAt: recent(4) }), 1062, 1041),
      {
        turns: 176,
        durationMinutes: 190,
      },
    ),
    'squad',
    1062,
    1041,
  ),
  'r-ffa': resultsFixture(
    add(
      anaRated(
        makeMatch({
          id: 'r-ffa',
          mode: 'ffa',
          players: ffaPlayers.slice(0, 8),
          placements: [3, 1, 7, 2, 8, 5, 4, 6],
          completedAt: recent(5),
        }),
        846,
        855,
      ),
      { turns: 162, durationMinutes: 174 },
    ),
    'ffa',
    846,
    855,
  ),
  'r-analysis': resultsFixture(
    record(
      anaRated(
        makeMatch({
          id: 'r-analysis',
          mode: '2v2',
          players: [ANA, BOB, CAROL, DAN],
          winner: 0,
          completedAt: recent(6),
        }),
        1268,
        1290,
      ),
      { turns: 198, cultureLeader: ANA.playerId },
      { durationMinutes: 214 },
    ),
    'duo',
    1268,
    1290,
  ),
  'r-legacy': {
    ...resultsFixture(
      add(
        makeMatch({
          id: 'r-legacy',
          mode: '2v2',
          players: [ANA, EVE, FINN, GUS],
          winner: 0,
          completedAt: recent(7),
          legacy: true,
          playType: null,
          settings: false,
          draft: false,
        }),
      ),
      'duo',
      1268,
      1268,
    ),
    before: null,
  },
  'r-pending': resultsFixture(
    add(
      anaRated(
        makeMatch({
          id: 'r-pending',
          mode: '1v1',
          players: [ANA, MAX],
          winner: 1,
          completedAt: recent(2),
          pendingRatings: true,
        }),
        1162,
        1144,
        false,
      ),
    ),
    'duel',
    1162,
    1162,
  ),
  'r-rank-up': resultsFixture(
    add(
      anaRated(
        makeMatch({ id: 'r-rank-up', mode: '1v1', players: [ANA, MAX], winner: 0, completedAt: recent(2) }),
        1188,
        1213,
      ),
      { turns: 154, durationMinutes: 141 },
    ),
    'duel',
    1188,
    1213,
  ),
}

export const RESULTS_STATES = [
  ['r-duel', '1v1 victory'],
  ['r-4v4', '4v4 defeat'],
  ['r-ffa', 'FFA placement'],
  ['r-analysis', 'Recorded, with highlights'],
  ['r-legacy', 'Before RP'],
  ['r-pending', 'RP not ready'],
  ['r-rank-up', 'Rank up'],
] as const
