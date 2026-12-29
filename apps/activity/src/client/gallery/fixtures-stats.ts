// Synthetic statistics for the gallery: rating history, game analysis, builds, keywords, tags, playstyle and
// trophies. Every name, ID and number here is invented. Builders take their inputs as arguments, so fixtures.ts
// can use them without an import cycle.
import type { PlayerIdentity, PublicMatch } from '../client/public-data'
import type {
  GameKeywordId,
  MatchPlayerData,
  OwnAverage,
  PublicGameKeyword,
  PublicLeaderboardMode,
  PublicPlayerTag,
  PublicPlayStyle,
  PublicRank,
  PublicRatingHistory,
  PublicRatingPoint,
  PublicTrophy,
  RatingHistoryQuery,
} from '../components/stats/profile-data'
import type { CivupAnalysisValues } from '@civup/analyzer/postgame'
import type { GameAnalysisTurn, PublicGameAnalysis } from '@civup/session/game-archive'
import type {
  PublicMatchSummary,
  PublicMatchSummaryLeader,
  PublicMatchSummaryMode,
} from '@civup/session/public-statistics'
import { CIVUP_ANALYSIS_METRICS } from '@civup/analyzer/postgame'
import { PUBLIC_RATING_BANDS, publicRatingRank, rankDivisionSuffix } from '@civup/rating'
import { netGoldTurns, OVERVIEW_METRICS, valueAt } from '../client/analysis-view'
import { buildSummary } from '../components/stats/build-order'
import { civHash } from '../components/stats/game-types'

const HOUR = 3_600_000
const DAY = 24 * HOUR

/** A small seeded generator, so every gallery load shows the same data. */
export function seeded(seed: number) {
  let state = (Math.abs(Math.round(seed)) % 2147483646) + 1
  const random = () => {
    state = (state * 16807) % 2147483647
    return (state - 1) / 2147483646
  }
  return {
    random,
    between: (min: number, max: number) => Math.round(min + random() * (max - min)),
    pick: <T>(values: readonly T[]) => values[Math.floor(random() * values.length)]!,
    shuffle: <T>(values: readonly T[]) =>
      values
        .map(value => ({ value, order: random() }))
        .sort((a, b) => a.order - b.order)
        .map(entry => entry.value),
  }
}

export const seedOf = (text: string) => [...text].reduce((sum, char) => (sum * 31 + char.charCodeAt(0)) % 2147483646, 7)

/** Tier names standing in for a server's ranked role labels. */
const TIER_NAMES: Record<string, string> = {
  tier1: 'Elite',
  tier2: 'Legion',
  tier3: 'Gladiator',
  tier4: 'Squire',
  tier5: 'Pleb',
}

/** The band a rating falls in and its label, mapped the way the server labels ranks. */
export function rankFor(rating: number): PublicRank & { tier: string; divisionMinimum: number; label: string } {
  const band = publicRatingRank(Math.max(0, rating))
  return {
    tier: band.tier,
    divisionMinimum: band.minimum,
    label: `${TIER_NAMES[band.tier] ?? band.tier}${rankDivisionSuffix(band.division)}`,
  }
}

const RATING_BANDS = PUBLIC_RATING_BANDS.map(band => rankFor(band.minimum))

/** Newest first; the first is the current season. Season 2 predates RP. */
export const HISTORY_SEASONS = [
  { id: 'season-4', number: 4, label: 'Season 4', system: 'rp' },
  { id: 'season-3', number: 3, label: 'Season 3', system: 'rp' },
  { id: 'season-2', number: 2, label: 'Season 2', system: 'legacy' },
] as const

export interface HistoryMode {
  mode: PublicLeaderboardMode
  /** RP now, as the profile shows it. */
  current: number
  games: number
}

/**
 * Rating history for each mode and season, answering queries the way the read will: the last 20, 50 or 100
 * games or all of them, with the rating before the first returned game. RP seasons have two breaks that cost RP.
 */
export function ratingHistories(input: {
  player: PlayerIdentity
  modes: HistoryMode[]
  leaders: string[]
  /** Newest first. Points link to these in turn. */
  matchIds: string[]
  now: number
  seed: number
}): (query: RatingHistoryQuery) => PublicRatingHistory | null {
  const { random, between, pick } = seeded(input.seed)
  const full = new Map<string, PublicRatingHistory>()
  for (const [seasonIndex, season] of HISTORY_SEASONS.entries()) {
    const end = input.now - seasonIndex * 120 * DAY - between(1, 20) * HOUR
    for (const mode of input.modes) {
      const legacy = season.system === 'legacy'
      const games = seasonIndex === 0 ? mode.games : between(Math.ceil(mode.games / 2), mode.games + 20)
      const current = seasonIndex === 0 ? mode.current : Math.max(300, mode.current + between(-180, 120))
      const start = legacy ? between(1350, 1550) : between(720, 820)
      const target = legacy ? start + between(-120, 160) : current
      const ffa = mode.mode === 'ffa'
      const steps = Array.from({ length: games }, () => {
        const placement = ffa ? between(1, 8) : null
        const result: 'win' | 'loss' = ffa ? (placement === 1 ? 'win' : 'loss') : random() < 0.55 ? 'win' : 'loss'
        const change = ffa
          ? Math.round((4.5 - placement!) * 7) || 2
          : result === 'win'
            ? between(10, 30)
            : -between(8, 26)
        return { placement, result, change, decay: 0 }
      })
      if (!legacy)
        for (const index of [Math.floor(games * 0.35), Math.floor(games * 0.7)])
          if (index > 0 && steps[index]) steps[index].decay = -between(20, 45)
      // Spread the remaining distance to the target over games of the matching sign, so signs stay right.
      const distance = target - start - steps.reduce((sum, step) => sum + step.change + step.decay, 0)
      const adjustable = steps.filter(step => (distance > 0 ? step.change > 0 : step.change < 0))
      for (const [index, step] of adjustable.entries()) {
        const share = Math.trunc(distance / adjustable.length)
        step.change += index === adjustable.length - 1 ? distance - share * (adjustable.length - 1) : share
      }
      const times: number[] = []
      let at = end
      for (let index = games - 1; index >= 0; index--) {
        times[index] = at
        at -= steps[index]!.decay ? between(14, 24) * DAY : between(4, 40) * HOUR
      }
      let rating = start
      const points = steps.map((step, index): PublicRatingPoint => {
        rating += step.change + step.decay
        return {
          matchId: input.matchIds[(games - 1 - index) % input.matchIds.length]!,
          at: times[index]!,
          rating,
          change: step.change,
          decay: step.decay,
          leaderId: input.leaders[Math.floor(random() ** 2 * input.leaders.length)] ?? pick(input.leaders),
          result: step.result,
          placement: step.placement,
        }
      })
      full.set(`${season.id}:${mode.mode}`, {
        player: input.player,
        season: {
          selection: seasonIndex === 0 ? 'current' : season.number,
          id: season.id,
          number: season.number,
          label: season.label,
        },
        mode: mode.mode,
        system: season.system,
        ready: true,
        start,
        current: points.at(-1)?.rating ?? start,
        totalGames: points.length,
        points,
        bands: legacy ? [] : RATING_BANDS,
      })
    }
  }
  const slices = new Map<string, PublicRatingHistory>()
  return query => {
    const key = `${query.season ?? HISTORY_SEASONS[0].id}:${query.mode}`
    const history = full.get(key)
    if (!history) return null
    const sliceKey = `${key}:${query.games}`
    const cached = slices.get(sliceKey)
    if (cached) return cached
    const count = query.games === 'all' ? history.points.length : Number(query.games)
    const first = Math.max(0, history.points.length - count)
    const slice = {
      ...history,
      start: first === 0 ? history.start : history.points[first - 1]!.rating,
      points: history.points.slice(first),
    }
    slices.set(sliceKey, slice)
    return slice
  }
}

const DISTRICT_ORDERS = [
  ['CAMPUS', 'COMMERCIAL_HUB', 'CAMPUS', 'THEATER', 'HARBOR', 'INDUSTRIAL_ZONE', 'CAMPUS', 'AQUEDUCT'],
  ['HOLY_SITE', 'CAMPUS', 'COMMERCIAL_HUB', 'HOLY_SITE', 'THEATER', 'ENCAMPMENT', 'CAMPUS'],
  ['THEATER', 'COMMERCIAL_HUB', 'THEATER', 'CAMPUS', 'ENTERTAINMENT_COMPLEX', 'GOVERNMENT', 'THEATER'],
  ['ENCAMPMENT', 'COMMERCIAL_HUB', 'CAMPUS', 'INDUSTRIAL_ZONE', 'ENCAMPMENT', 'HARBOR'],
  ['COMMERCIAL_HUB', 'HARBOR', 'CAMPUS', 'THEATER', 'GOVERNMENT', 'INDUSTRIAL_ZONE', 'AQUEDUCT', 'CAMPUS'],
]
const WONDERS = [
  'PYRAMIDS',
  'STONEHENGE',
  'ORACLE',
  'HANGING_GARDENS',
  'GREAT_LIBRARY',
  'COLOSSUS',
  'PETRA',
  'TERRACOTTA_ARMY',
  'MACHU_PICCHU',
  'CHICHEN_ITZA',
  'FORBIDDEN_CITY',
  'ALHAMBRA',
]
const GOVERNORS = [
  'THE_EDUCATOR',
  'THE_MERCHANT',
  'THE_BUILDER',
  'THE_DEFENDER',
  'THE_AMBASSADOR',
  'THE_CARDINAL',
  'THE_RESOURCE_MANAGER',
]
const GOVERNMENT_PATHS = [
  ['CHIEFDOM', 'CLASSICAL_REPUBLIC', 'MERCHANT_REPUBLIC', 'DEMOCRACY'],
  ['CHIEFDOM', 'OLIGARCHY', 'MONARCHY', 'FASCISM'],
  ['CHIEFDOM', 'AUTOCRACY', 'THEOCRACY', 'COMMUNISM'],
]

const EMPTY_VALUES = Object.fromEntries(
  Object.keys(CIVUP_ANALYSIS_METRICS).map(metric => [metric, null]),
) as CivupAnalysisValues

type AnalysisEvent = PublicGameAnalysis['events'][number]

export interface AnalysisOptions {
  /** Last recorded turn. */
  turns: number
  seed: number
  /** Turns without a save. */
  gaps?: { fromTurn: number; toTurn: number }[]
  /** This player's culture pulls ahead in the middle game. */
  cultureLeader?: string
}

/** A recorded game: yields that grow with each player's strength, and the events a build order reads. */
export function fakeAnalysis(match: PublicMatch, options: AnalysisOptions): PublicGameAnalysis {
  const { random, between, pick, shuffle } = seeded(options.seed)
  const last = options.turns
  const missing = (turn: number) => options.gaps?.some(gap => turn >= gap.fromTurn && turn <= gap.toTurn) ?? false
  const turns = Array.from({ length: last }, (_, index) => index + 1).filter(turn => !missing(turn))
  const wonders = shuffle(WONDERS)
  const events: AnalysisEvent[] = []
  const event = (playerId: string, type: AnalysisEvent['type'], turn: number, details: AnalysisEvent['details']) => {
    if (turn <= last)
      events.push({ type, turn, previousTurn: turn - 1, evidence: 'snapshot-difference', details, playerId })
  }
  const size = match.participants.length
  const setup = match.participants.map((player, slot) => {
    const placement = player.placement ?? size
    const strength =
      match.gameMode === 'ffa'
        ? 1.25 - (placement / size) * 0.5 + random() * 0.15
        : placement === 1
          ? 1.05 + random() * 0.25
          : 0.8 + random() * 0.25
    const cityEvery = between(7, 13)
    return {
      player,
      slot,
      strength,
      cityEvery,
      maxCities: Math.round(3 + strength * between(3, 7)),
      captured: [] as { turn: number; delta: number }[],
      weights: {
        science: 0.8 + random() * 0.5,
        culture: player.playerId === options.cultureLeader ? 1.8 : 0.7 + random() * 0.5,
        production: 0.8 + random() * 0.4,
        gold: 0.7 + random() * 0.5,
        faith: 0.3 + random() * 0.8,
      },
    }
  })
  // One city changes hands late in team games: a winner takes it from a loser.
  const winners = setup.filter(entry => entry.player.placement === 1)
  const losers = setup.filter(entry => entry.player.placement !== 1)
  if (match.gameMode !== 'ffa' && last > 130 && winners.length && losers.length) {
    const taker = pick(winners)
    const victim = pick(losers)
    const turn = between(110, last - 10)
    taker.captured.push({ turn, delta: 1 })
    victim.captured.push({ turn, delta: -1 })
    event(taker.player.playerId, 'cityOwnerChanged', turn, { cityId: 9000 + victim.slot })
  }
  const players = setup.map(entry => {
    const { player, strength, weights } = entry
    const founded = (turn: number) => Math.min(entry.maxCities, 1 + Math.floor(Math.max(0, turn - 3) / entry.cityEvery))
    const cities = (turn: number) =>
      founded(turn) + entry.captured.reduce((sum, change) => sum + (turn >= change.turn ? change.delta : 0), 0)
    for (let count = 1; count <= entry.maxCities; count++)
      event(player.playerId, 'cityFirstObserved', count === 1 ? 1 : 3 + (count - 1) * entry.cityEvery, {
        cityId: entry.slot * 100 + count,
      })
    let districtTurn = between(14, 20)
    for (const [index, district] of pick(DISTRICT_ORDERS).entries()) {
      event(player.playerId, 'districtBuilt', districtTurn, {
        districtType: civHash(`DISTRICT_${district}`),
        cityId: entry.slot * 100 + (index % founded(districtTurn)) + 1,
      })
      districtTurn += between(8, 16)
    }
    const wonderCount = strength > 1.1 ? between(1, 2) : random() < 0.35 ? 1 : 0
    for (let index = 0; index < wonderCount && wonders.length; index++)
      event(player.playerId, 'cityBuiltItemCompleted', between(32, 140), {
        itemHash: civHash(`BUILDING_${wonders.shift()!}`),
      })
    for (const [index, governor] of shuffle(GOVERNORS).slice(0, between(3, 5)).entries())
      event(player.playerId, 'governorAssigned', [22, 40, 62, 90, 120][index]! + between(-4, 4), {
        governorType: civHash(`GOVERNOR_${governor}`),
      })
    for (const [index, government] of pick(GOVERNMENT_PATHS).entries())
      event(
        player.playerId,
        'governmentChanged',
        [between(18, 30), between(55, 80), between(110, 150), between(190, 230)][index]!,
        {
          currentGovernment: civHash(`GOVERNMENT_${government}`),
        },
      )
    if (strength > 1.05)
      event(player.playerId, 'ageChanged', between(60, 90), { currentHasGoldenAge: true, previousHasGoldenAge: false })
    else if (strength < 0.9)
      event(player.playerId, 'ageChanged', between(60, 90), { currentHasDarkAge: true, previousHasDarkAge: false })
    const districtTurns = events
      .filter(value => value.playerId === player.playerId && value.type === 'districtBuilt')
      .map(value => value.turn)
    const grow = (turn: number, weight: number) =>
      Math.max(1, Math.round(strength * weight * (2 + 0.35 * turn + 0.0045 * turn ** 2) * (0.95 + random() * 0.1)))
    return {
      slot: entry.slot,
      playerId: player.playerId,
      team: player.team,
      turns: turns.map((turn): GameAnalysisTurn => {
        const count = cities(turn)
        const population = Math.round(count * (1 + turn / 22) * (0.8 + strength * 0.3))
        // Culture leaders pull ahead after turn 60.
        const culture = weights.culture > 1.5 && turn > 60 ? weights.culture * (1 + (turn - 60) / 120) : weights.culture
        return {
          turn,
          coverage: 'observed',
          values: {
            ...EMPTY_VALUES,
            science: grow(turn, weights.science),
            culture: grow(turn, culture),
            production: grow(turn, weights.production * 1.3),
            goldIncome: grow(turn, weights.gold),
            maintenance: Math.round(turn ** 2 / 200),
            faithIncome: grow(turn, weights.faith * 0.6),
            food: Math.round(population * 1.6),
            treasury: between(40, 260) + turn * 2,
            cities: count,
            population,
            districts: districtTurns.filter(value => value <= turn).length,
            technologies: Math.round(turn * 0.32 * strength * weights.science),
            civics: Math.round(turn * 0.26 * strength * culture),
            tradeRoutes: Math.max(0, Math.floor((turn - 30) / 25)),
            ...fakeCombat(turn, strength, entry.slot),
          },
        }
      }),
    }
  })
  const goldTransfers = fakeGoldTransfers(players, between)
  for (const player of players)
    for (const point of player.turns)
      Object.assign(point.values, goldValues(goldTransfers, player.playerId, point.turn))
  return {
    schemaVersion: 1,
    status: 'completed',
    matchId: match.id,
    attemptId: `${match.id}-attempt`,
    settingsRevision: 3,
    analysisVersion: 1,
    metrics: CIVUP_ANALYSIS_METRICS,
    coverage: { state: 'partial', wholeMatch: 'unknown', turns, gaps: options.gaps ?? [], failedCaptures: 0 },
    players,
    events: events.sort((a, b) => a.turn - b.turn),
    goldTransfers,
    performance: { status: 'unavailable', reason: 'not-calibrated' },
  }
}

/** Fighting from turn 40 on, heavier for stronger players. */
function fakeCombat(turn: number, strength: number, slot: number) {
  const war = Math.max(0, turn - 40)
  const dealt = Math.round(war ** 1.6 * strength * (1 + (slot % 3) * 0.2))
  const taken = Math.round(war ** 1.6 * (2.1 - strength) * (1 + ((slot + 1) % 3) * 0.2))
  return {
    damageDealt: dealt,
    damageTaken: taken,
    damageDealtUnits: Math.round(dealt * 0.8),
    damageDealtCities: dealt - Math.round(dealt * 0.8),
    damageTakenUnits: Math.round(taken * 0.8),
    damageTakenCities: taken - Math.round(taken * 0.8),
    damageDealtOther: Math.round(war * 6 * strength),
    damageTakenOther: Math.round(war * 4),
    kills: Math.floor(dealt / 140),
    unitsLost: Math.floor(taken / 140),
    killsOther: Math.floor(war / 12),
    unitsLostOther: Math.floor(war / 30),
    unitsCaptured: Math.floor(war / 45),
    citiesConquered: strength > 1.1 ? Math.floor(war / 50) : 0,
    citiesLost: strength < 0.9 ? Math.floor(war / 60) : 0,
    pillagedImprovements: Math.floor((war * (2.1 - strength)) / 18),
    pillagedBuildings: Math.floor((war * (2.1 - strength)) / 40),
    pillagedDistricts: Math.floor((war * (2.1 - strength)) / 60),
  }
}

type GoldTransfer = NonNullable<PublicGameAnalysis['goldTransfers']>[number]

/** Teammates, or neighbours in a free-for-all, send each other gold now and then. */
function fakeGoldTransfers(
  players: readonly { playerId: string; team: number | null }[],
  between: (low: number, high: number) => number,
): GoldTransfer[] {
  const transfers: GoldTransfer[] = []
  for (const [index, from] of players.entries()) {
    const to =
      players.find(other => other !== from && from.team != null && other.team === from.team) ??
      players[(index + 1) % players.length]
    if (!to || to === from) continue
    for (let turn = between(10, 25); turn < 160; turn += between(12, 30))
      transfers.push({
        turn,
        fromPlayerId: from.playerId,
        toPlayerId: to.playerId,
        amount: between(4, 30) * 10,
        duration: 0,
      })
    if (index % 2 === 0)
      transfers.push({
        turn: between(50, 90),
        fromPlayerId: from.playerId,
        toPlayerId: to.playerId,
        amount: between(5, 20),
        duration: 30,
      })
  }
  return transfers.sort((a, b) => a.turn - b.turn)
}

function goldValues(transfers: readonly GoldTransfer[], playerId: string, turn: number) {
  const sum = (side: 'fromPlayerId' | 'toPlayerId', perTurn: boolean) =>
    transfers
      .filter(
        item =>
          item[side] === playerId &&
          (perTurn
            ? item.duration > 0 && item.turn <= turn && turn < item.turn + item.duration
            : item.duration === 0 && item.turn <= turn),
      )
      .reduce((total, item) => total + item.amount, 0)
  return {
    goldGiven: sum('fromPlayerId', false),
    goldReceived: sum('toPlayerId', false),
    goldPerTurnGiven: sum('fromPlayerId', true),
    goldPerTurnReceived: sum('toPlayerId', true),
  }
}

const WIN_KEYWORDS: GameKeywordId[] = [
  'unstoppable',
  'leader',
  'victorious',
  'late-bloomer',
  'comeback',
  'steady',
  'rollercoaster',
]
const LOSS_KEYWORDS: GameKeywordId[] = [
  'steady',
  'rollercoaster',
  'faded-late',
  'struggling',
  'best-in-defeat',
  'unlucky',
  'slow-starter',
]

/** Zero to two keywords that fit the result. */
export function fakeKeywords(won: boolean, turns: number, seed: number): PublicGameKeyword[] {
  const { random, between, shuffle } = seeded(seed)
  const roll = random()
  const count = roll < 0.3 ? 0 : roll < 0.75 ? 1 : 2
  return shuffle(won ? WIN_KEYWORDS : LOSS_KEYWORDS)
    .slice(0, count)
    .map(id => {
      const fromTurn = between(1, Math.floor(turns / 2))
      return { id, fromTurn, toTurn: between(fromTurn + 20, turns) }
    })
}

/** The match with each player's build and keywords from its analysis, as match rows will carry them. */
export function withBuilds(match: PublicMatch, report: PublicGameAnalysis): PublicMatch {
  const last = report.coverage.turns.at(-1) ?? 1
  return {
    ...match,
    participants: match.participants.map((player): MatchPlayerData => ({
      ...player,
      build: buildSummary(report, player.playerId),
      keywords: fakeKeywords(player.placement === 1, last, seedOf(`${match.id}:${player.playerId}`)),
    })),
  }
}

/** The player's average over their recent games at turn 100, or at the last turn of a shorter game. */
export function ownAverage(report: PublicGameAnalysis, playerId: string, games: number): OwnAverage | null {
  const turns = netGoldTurns(report.players.find(player => player.playerId === playerId)?.turns ?? [])
  const turn = report.coverage.turns.includes(100) ? 100 : report.coverage.turns.at(-1)
  if (!turns.length || turn == null) return null
  const { random } = seeded(seedOf(`${report.matchId}:${playerId}:average`))
  const values: OwnAverage['values'] = {}
  for (const { metric } of OVERVIEW_METRICS) {
    const value = valueAt(turns, metric, turn)
    if (value != null) values[metric] = Math.round(value * (0.75 + random() * 0.5) * 10) / 10
  }
  return { turn, games, values }
}

const tags = (list: PublicPlayerTag[]) => list

export const PLAYER_TAGS = {
  regular: (leaderId: string, games: number): PublicPlayerTag[] => [
    { id: 'main', values: { leaderId, games }, sample: null },
    { id: 'culture-heavy', values: { percentile: 91 }, sample: 14 },
    { id: 'fast-settler', values: { cities: 5 }, sample: 14 },
  ],
  veteran: (leaderId: string, games: number): PublicPlayerTag[] => [
    { id: 'top-10', values: { position: 1 }, sample: null },
    { id: 'experienced', values: { leaderId, games }, sample: null },
    { id: 'specialist', values: { share: 54 }, sample: null },
  ],
  returning: tags([
    { id: 'back-after-break', values: { days: 41 }, sample: null },
    { id: 'new-to-ranked', values: { games: 8 }, sample: null },
  ]),
  explorer: tags([
    { id: 'hut-hunter', values: { huts: 6 }, sample: 9 },
    { id: 'good-mood', values: {}, sample: null },
  ]),
  struggling: tags([
    { id: 'cold-streak', values: { games: 4 }, sample: null },
    { id: 'tall', values: { population: 14 }, sample: 6 },
  ]),
}

export const PLAY_STYLES = {
  regular: {
    mode: 'duel',
    games: 14,
    axes: { aggression: 34, expansion: 71, tempo: 58, economy: 49, science: 66, culture: 92 },
    population: 412,
  },
  veteran: {
    mode: 'duel',
    games: 20,
    axes: { aggression: 81, expansion: 64, tempo: 88, economy: 72, science: 77, culture: 40 },
    population: 412,
  },
  /** Too few recorded games for two axes. */
  partial: {
    mode: 'duel',
    games: 6,
    axes: { aggression: null, expansion: 52, tempo: null, economy: 47, science: 61, culture: 38 },
    population: 412,
  },
} satisfies Record<string, PublicPlayStyle>

export const trophies = (
  now: number,
  list: [event: string, placement: number, daysAgo: number, url?: string][],
): PublicTrophy[] =>
  list.map(([event, placement, daysAgo, url], index) => ({
    id: `trophy-${index + 1}`,
    event,
    placement,
    awardedAt: now - daysAgo * DAY,
    source: 'tournament',
    url: url ?? null,
  }))

/** One player's matches with these teammates and opponents in this mode, filtered the way the match read does. */
export function lineupMatches(
  matches: readonly PublicMatch[],
  playerId: string,
  filter: { with: readonly string[]; against: readonly string[]; mode: string },
): PublicMatch[] {
  return matches.filter(match => {
    const owner = match.participants.find(player => player.playerId === playerId)
    if (!owner || (filter.mode !== 'all' && match.gameMode !== filter.mode)) return false
    const team = (id: string) => match.participants.find(player => player.playerId === id)
    if (filter.with.length && owner.team == null) return false
    return (
      filter.with.every(id => team(id) && team(id)!.team === owner.team) &&
      filter.against.every(id => {
        const other = team(id)
        return !!other && (owner.team == null || other.team == null || other.team !== owner.team)
      })
    )
  })
}

/** Ahead of every placed opponent is a win; no placed opponent leaves the match undecided. */
function opponentResult(match: PublicMatch, againstIds: readonly string[], place: number): boolean | null {
  const placements = againstIds.flatMap(id => match.participants.find(value => value.playerId === id)?.placement ?? [])
  return placements.length ? place < Math.min(...placements) : null
}

/** What `/matches/summary` returns for these matches; FFA with opponents counts finishing ahead of all of them. */
export function fixtureMatchSummary(
  matches: readonly PublicMatch[],
  playerId: string,
  againstIds: readonly string[],
): PublicMatchSummary {
  const modes = new Map<string, PublicMatchSummaryMode>()
  const leaders = new Map<string, PublicMatchSummaryLeader>()
  let wins = 0
  let losses = 0
  for (const match of matches) {
    const player = match.participants.find(value => value.playerId === playerId)
    if (!player) continue
    const place = player.placement
    const won =
      place == null
        ? null
        : match.gameMode === 'ffa' && againstIds.length
          ? opponentResult(match, againstIds, place)
          : place === 1
    const mode = modes.get(match.gameMode) ?? {
      mode: match.gameMode,
      modeLabel: match.modeLabel,
      games: 0,
      wins: 0,
      losses: 0,
    }
    mode.games++
    if (won === true) mode.wins++
    if (won === false) mode.losses++
    modes.set(match.gameMode, mode)
    if (won === true) wins++
    if (won === false) losses++
    if (player.leaderId) {
      const leader = leaders.get(player.leaderId) ?? { leaderId: player.leaderId, games: 0, wins: 0 }
      leader.games++
      if (won) leader.wins++
      leaders.set(player.leaderId, leader)
    }
  }
  const times = matches.map(match => match.completedAt ?? match.createdAt)
  return {
    season: {
      selection: 'current',
      id: HISTORY_SEASONS[0].id,
      number: HISTORY_SEASONS[0].number,
      label: HISTORY_SEASONS[0].label,
    },
    games: matches.length,
    wins,
    losses,
    winRate: wins + losses ? (wins / (wins + losses)) * 100 : null,
    byMode: [...modes.values()].sort((a, b) => b.games - a.games),
    leaders: [...leaders.values()].sort((a, b) => b.games - a.games).slice(0, 5),
    firstAt: times.length ? Math.min(...times) : null,
    lastAt: times.length ? Math.max(...times) : null,
    truncated: false,
  }
}
