import type { AnalysisView } from '../client/analysis-view'
import type { Benchmark, BenchmarkMode, LivePace } from '../client/pace/types'
import type { CivupPacePlayer, CivupPaceSection, RankBand } from '@civup/analyzer/pace'
import type { CivupPostgameReport, FrontContact, MilitaryPlayer, StartFacts } from '@civup/analyzer/postgame'
import { winProbability } from '@civup/analyzer/postgame'
import { canonicalAnalysisView, localAnalysisView } from '../client/analysis-view'
import { civHash } from '../components/stats/game-types'
import { leaderGuideBenchmarks } from './fixtures-leader-guide'

interface GamePlayer {
  slot: number
  team: number | null
  leader: string | null
  civilization: string | null
  isHuman: boolean
  values: Record<string, (number | null)[]>
  log: { turns: number[] } & Record<string, (number | null)[]>
  rows: Record<'mines' | 'buildersBuilt' | 'builderChargesUsed' | 'productionPerCitizen', (number | null)[]>
  timings: Record<string, number>
}
const turnsList = Array.from({ length: 80 }, (_, i) => i + 1)
const seats = [
  ['TRAJAN', 'ROME'],
  ['GITARJA', 'INDONESIA'],
  ['PERICLES', 'GREECE'],
  ['YONGLE', 'CHINA'],
  ['SEONDEOK', 'KOREA'],
  ['HOJO', 'JAPAN'],
  ['SHAKA', 'ZULU'],
  ['KUPE', 'MAORI'],
] as const

function samplePlayer([leader, civilization]: (typeof seats)[number], slot: number): GamePlayer {
  const scale = 1 + (slot % 3) / 10
  const curve = (base: number, step: number) =>
    turnsList.map(turn => Math.round((base + turn * step * scale) * (1 + turn / 45)))
  const cities = turnsList.map(turn => 1 + Math.floor(turn / (11 + slot)))
  const population = turnsList.map(turn => 1 + Math.floor((turn * scale) / 2))
  const production = curve(4, 1.5)
  const values = {
    cities,
    population,
    production,
    science: curve(2, 0.6).map((value, i) => Math.round(value * (1 + 0.2 * Math.sin(i / 14 + slot)))),
    culture: curve(1, 0.5),
    food: curve(5, 1),
  }
  const gold = curve(5, 0.7)
  const faith = curve(0, 0.2)
  return {
    slot,
    team: slot < 4 ? 0 : 1,
    leader: `LEADER_${leader}`,
    civilization: `CIVILIZATION_${civilization}`,
    isHuman: true,
    values: { ...values, goldIncome: gold, faithIncome: faith },
    log: { ...values, turns: turnsList, gold, faith },
    rows: {
      mines: turnsList.map(turn => Math.floor(turn / (9 + slot))),
      buildersBuilt: turnsList.map(turn => Math.floor(turn / 12)),
      builderChargesUsed: turnsList.map(turn => Math.max(0, Math.floor(turn / 4) - 3)),
      productionPerCitizen: production.map((value, i) => value / population[i]!),
    },
    timings: {
      firstSettler: 8 + slot,
      secondCity: 11 + slot,
      firstBuilder: 12,
      firstDistrict: 20 + slot,
      campus: 30 + slot,
    },
  }
}

const GAME = {
  speed: 'GAMESPEED_ONLINE',
  mode: 'squad' as const,
  turns: turnsList,
  players: seats.map(samplePlayer),
  events: seats.map((_, slot) => [35, slot, 'g'] as const),
}

export const NAMES = ['Ana', 'Bo', 'Cy', 'Dee', 'Eli', 'Fay', 'Gus', 'Hal']
/** The player the views are drawn for: slot 1. */
export const YOU = 1

const LOG_METRICS = ['cities', 'population', 'science', 'culture', 'production', 'food', 'gold', 'faith'] as const

function logRows(player: GamePlayer, until = Infinity) {
  return player.log.turns.flatMap((turn, index) =>
    turn > until
      ? []
      : [
          {
            turn,
            metrics: Object.fromEntries(
              LOG_METRICS.flatMap(metric => {
                const value = player.log[metric]?.[index]
                return value == null ? [] : [[metric, value]]
              }),
            ),
          },
        ],
  )
}

/** The player's own stats rows up to a turn, as the desktop app sends them during a game. */
export function liveRows(turn: number, slot = YOU): LivePace {
  const player = GAME.players.find(entry => entry.slot === slot)!
  return {
    status: 'ready',
    leader: player.leader,
    civilization: player.civilization,
    speed: GAME.speed,
    sessionId: null,
    updatedAt: 1,
    rows: logRows(player, turn),
  }
}

function pacePlayer(player: GamePlayer): CivupPacePlayer {
  return {
    slot: player.slot,
    leader: player.leader,
    isHuman: player.isHuman,
    log: logRows(player),
    turns: GAME.turns.map((turn, index) => ({
      turn,
      mines: player.rows.mines[index] ?? 0,
      buildersBuilt: player.rows.buildersBuilt[index] ?? null,
      builderChargesUsed: player.rows.builderChargesUsed[index] ?? null,
      productionPerCitizen: player.rows.productionPerCitizen[index] ?? null,
      productionSource: player.rows.productionPerCitizen[index] == null ? null : 'log',
    })),
    timings: player.timings,
    districts: districts(player),
  } as CivupPacePlayer
}

/** Made-up districts: five finished ones and a sixth still being built. */
function districts({ slot, timings }: GamePlayer): CivupPacePlayer['districts'] {
  const first = timings.firstDistrict!
  return [
    [slot % 2 ? 'DISTRICT_HOLY_SITE' : 'DISTRICT_GOVERNMENT', first - 5, first, false, 1] as const,
    ['DISTRICT_CAMPUS', 24, timings.campus!, false, 2] as const,
    ['DISTRICT_COMMERCIAL_HUB', 38, 44 + slot, true, 1] as const,
    ['DISTRICT_CAMPUS', 46, 52, false, 3] as const,
    ['DISTRICT_INDUSTRIAL_ZONE', 58, 66, false, 1] as const,
    ['DISTRICT_THEATER', 78, null, true, 2] as const,
  ].map(([type, placed, built, discounted, city]) => ({ type: civHash(type), placed, built, discounted, city }))
}

function turns(player: GamePlayer) {
  return GAME.turns.map((turn, index) => ({
    turn,
    coverage: 'observed' as const,
    values: {
      ...Object.fromEntries(Object.entries(player.values).map(([key, column]) => [key, column[index] ?? null])),
      maintenance: Math.round(turn ** 2 / 80),
      treasury: Math.round(
        (turn * (4 + (player.slot % 4)) + 32) * (0.79 + 0.18 * Math.sin(turn / 4 + player.slot)) -
          (turn % (13 + player.slot)) * 1.6,
      ),
      units: 2 + Math.floor(turn / (3 + player.slot)),
      militaryStrength: Math.round(
        20 + turn * (5 + ((player.slot * 7) % 11) / 6) * (1 + 0.35 * Math.sin(turn / 7 + player.slot * 1.7)),
      ),
      technologies: Math.floor(turn / (2.2 + player.slot / 8)),
      civics: Math.floor(turn / (2.5 + player.slot / 5)),
      districtsBuilt: Math.floor(turn / (3 + player.slot / 2)),
      tradeRoutes: Math.floor(turn / (13 + player.slot)),
      improvements: Math.floor(turn / (2 + player.slot / 3)),
      wonders: Number(turn >= 48 + player.slot),
      kills: Math.max(0, Math.floor((turn - 35) / (4 + player.slot))),
      damageDealt: Math.max(0, (turn - 35) * (9 + player.slot)),
      damageTaken: Math.max(0, (turn - 35) * (12 - player.slot)),
      unitsLost: Math.max(0, Math.floor((turn - 35) / (7 - (player.slot % 4)))),
      citiesConquered: 0,
      citiesLost: 0,
      pillagedImprovements: 0,
      pillagedBuildings: 0,
      pillagedDistricts: 0,
    },
  }))
}

function event([turn, slot]: (typeof GAME.events)[number]) {
  return {
    turn,
    previousTurn: turn - 1,
    evidence: 'snapshot-difference',
    slot,
    type: 'ageChanged',
    details: { currentHasGoldenAge: true, previousHasGoldenAge: false },
  }
}

const pace: CivupPaceSection = { speed: GAME.speed, mode: GAME.mode, players: GAME.players.map(pacePlayer) }

/** The game as the desktop app analyses it locally: slots labelled by player number, no ratings. */
export function localGameView(): AnalysisView {
  const report = {
    coverage: { turns: GAME.turns, gaps: [], failed: [] },
    players: GAME.players.map(player => ({
      slot: player.slot,
      classification: 'major',
      identities: [{ team: player.team, leader: player.leader, civilization: player.civilization }],
      turns: turns(player),
    })),
    events: GAME.events.map(event),
    goldTransfers: null,
    pace,
  } as unknown as CivupPostgameReport
  return localAnalysisView(report, slot => `Player ${slot + 1}`)
}

/** Made-up final log totals per slot: damage dealt and taken, units defeated and lost, improvements pillaged. */
const WAR = [
  [3120, 2210, 21, 12, 1],
  [1480, 1905, 9, 14, 6],
  [2275, 1340, 15, 8, 0],
  [0, 0, 0, 0, 0],
  [1690, 2510, 10, 17, 9],
  [2360, 2145, 14, 15, 3],
  [1405, 2220, 10, 13, 4],
  [0, 0, 0, 0, 0],
] as const

const LOG_VALUES = [
  'damageDealtCities',
  'damageDealtOther',
  'damageTakenOther',
  'killsOther',
  'kills',
  'damageDealt',
  'damageTaken',
  'unitsLost',
  'citiesConquered',
  'citiesLost',
  'pillagedImprovements',
  'pillagedBuildings',
  'pillagedDistricts',
]

/** Two big fights around turns 45 and 68 with skirmishes between them. */
const fighting = turnsList.map(turn =>
  turn < 30
    ? 0
    : 9 * Math.exp(-(((turn - 45) / 3) ** 2)) + 14 * Math.exp(-(((turn - 68) / 4) ** 2)) + (turn % 5 ? 0 : 1.2),
)
const fought = fighting.map((_, index) => fighting.slice(0, index + 1).reduce((sum, value) => sum + value, 0))

const UNITS = [
  { type: 'UNIT_CROSSBOWMAN', share: 0.42, made: 7, cost: 90 },
  { type: 'UNIT_KNIGHT', share: 0.27, made: 5, cost: 110 },
  { type: 'UNIT_ARCHER', share: 0.14, made: 4, cost: 30 },
  { type: 'UNIT_WARRIOR', share: 0.09, made: 3, cost: 20 },
  { type: 'DISTRICT_ENCAMPMENT', share: 0.05, made: 0, cost: 0 },
  { type: 'UNIT_MODDED_HUSSAR', share: 0.03, made: 1, cost: 125 },
]

/** Made-up combat details that add up to about the totals in `WAR`. */
function militaryPlayer(slot: number, enemies: number[]): MilitaryPlayer {
  const [dealt, taken, killed, lost, own] = WAR[slot]!
  const units = UNITS.map((unit, index) => {
    const made = dealt ? Math.max(Number(unit.made > 0), unit.made - ((slot + index) % 3)) : index === 3 ? 3 : 0
    return {
      type: unit.type,
      dealt: Math.round(dealt * unit.share),
      taken: Math.round(taken * UNITS[(index + slot) % UNITS.length]!.share),
      killed: Math.round(killed * unit.share),
      lost: Math.min(made, Math.round(lost * unit.share)),
      made,
      production: made * unit.cost,
    }
  })
  const opponents = enemies
    .filter(enemy => dealt && WAR[enemy]![0])
    .map((enemy, index) => {
      const part = enemies.length === 1 ? 1 : [0.55, 0.3, 0.15][index]!
      return {
        slot: enemy,
        dealt: Math.round(dealt * part),
        taken: Math.round(taken * part),
        killed: Math.round(killed * part),
        lost: Math.round(lost * part),
      }
    })
  return {
    slot,
    healed: dealt
      ? [
          { turn: 47, hp: Math.round(taken * 0.3) },
          { turn: 70, hp: Math.round(taken * 0.25) },
        ]
      : [],
    units: units.filter(unit => unit.made || unit.dealt),
    opponents,
    bestUnit: dealt ? { type: 'UNIT_CROSSBOWMAN', dealt: Math.round(dealt * 0.18), kills: slot % 2 ? null : 5 } : null,
    army: {
      production: units.reduce((sum, unit) => sum + unit.production, 0),
      made: units.reduce((sum, unit) => sum + unit.made, 0),
      killedWorth: killed * 68,
      lostWorth: lost * 61,
    },
    pillaged: { improvements: (own * 3) % 8, buildings: slot % 2, districts: 0 },
  }
}

/** Bo's army stands in Seondeok's land for eleven turns. */
const CONTACTS: FrontContact[] = Array.from({ length: 11 }, (_, index) => ({
  turn: 60 + index,
  slot: 1,
  enemy: 4,
  outgoing: true,
  incoming: false,
  units: 2 + (index % 5),
}))

function logValues(slot: number, turn: number) {
  const share = fought[turn - 1]! / fought.at(-1)!
  const [damageDealt, damageTaken, kills, unitsLost, pillagedImprovements] = WAR[slot]!.map(total =>
    Math.round(total * share),
  )
  return {
    damageDealt,
    damageTaken,
    kills,
    unitsLost,
    pillagedImprovements,
    damageDealtCities: Math.round(damageDealt! * 0.12),
    damageDealtOther: Math.round(share * 140),
    damageTakenOther: Math.round(share * 95),
    killsOther: Math.floor(share * 3),
  }
}

/** A few players of the same game, named, with who won and how. Slots in `won` won. */
function recordedGameView(
  slots: number[],
  {
    won,
    outcome,
    captures = [],
    gold = [],
    logs = true,
  }: Pick<AnalysisView, 'outcome'> & {
    won: number[]
    captures?: Capture[]
    gold?: CivupPostgameReport['goldTransfers']
    logs?: boolean
  },
): AnalysisView {
  const players = GAME.players
    .filter(player => slots.includes(player.slot))
    .map(player => (slots.length === 2 ? { ...player, team: null } : player))
  const taken = (count: 'by' | 'from', slot: number, turn: number) =>
    captures.filter(capture => capture[count] === slot && capture.turn <= turn).length
  const report = {
    coverage: { turns: GAME.turns, gaps: [], failed: [] },
    players: players.map(player => ({
      slot: player.slot,
      classification: 'major',
      identities: [{ team: player.team, leader: player.leader, playerName: NAMES[player.slot] }],
      turns: turns(player).map(({ values, ...point }) => ({
        ...point,
        values: {
          ...values,
          ...logValues(player.slot, point.turn),
          citiesConquered: taken('by', player.slot, point.turn),
          citiesLost: taken('from', player.slot, point.turn),
          ...(!logs && Object.fromEntries(LOG_VALUES.map(key => [key, null]))),
        },
      })),
    })),
    events: [
      ...GAME.events.filter(([, slot]) => slots.includes(slot)).map(event),
      ...KEY_TECHS.filter(([, slot]) => slots.includes(slot)).map(([turn, slot, type]) => ({
        turn,
        previousTurn: turn - 1,
        evidence: 'snapshot-difference',
        slot,
        type: type.startsWith('TECH_') ? 'techCompleted' : 'civicCompleted',
        details: { hash: civHash(type) },
      })),
      ...captures.map(({ turn, by, from, city }) => ({
        turn,
        previousTurn: turn - 1,
        evidence: 'snapshot-difference',
        slot: by,
        type: 'cityOwnerChanged',
        details: { previousOwner: from, currentOwner: by, name: city },
      })),
    ],
    goldTransfers: logs ? gold : null,
    pace: {
      ...pace,
      mode: slots.length === 2 ? 'duel' : 'squad',
      players: pace.players.filter(player => slots.includes(player.slot)),
    },
    starts: STARTS.filter(start => slots.includes(start.seat)),
  } as unknown as CivupPostgameReport
  const view = localAnalysisView(
    {
      ...report,
      ...(logs && {
        military: {
          players: players.map(({ slot, team }) =>
            militaryPlayer(
              slot,
              players.filter(other => other.slot !== slot && (team == null || other.team !== team)).map(o => o.slot),
            ),
          ),
        },
        frontContacts: CONTACTS.filter(row => slots.includes(row.slot) && slots.includes(row.enemy)),
      }),
    },
    slot => `Player ${slot + 1}`,
  )
  if (won.length) for (const subject of view.subjects) subject.placement = won.includes(subject.slot!) ? 1 : 2
  return { ...view, ...(outcome && { outcome }) }
}

const KEY_TECHS = [
  [48, 1, 'TECH_MACHINERY'],
  [51, 4, 'TECH_MACHINERY'],
  [55, 0, 'TECH_MACHINERY'],
  [57, 0, 'TECH_STIRRUPS'],
  [57, 5, 'TECH_STIRRUPS'],
  [44, 0, 'CIVIC_FEUDALISM'],
  [46, 1, 'CIVIC_FEUDALISM'],
  [64, 5, 'TECH_EDUCATION'],
] as const

interface Capture {
  turn: number
  by: number
  from: number
  city: string
}

export const concededView = () =>
  recordedGameView([0, 1, 2, 4, 5, 6], {
    won: [0, 1, 2],
    outcome: { type: 'concession' },
    captures: [
      { turn: 61, by: 0, from: 4, city: 'LOC_CITY_NAME_SEOUL' },
      { turn: 72, by: 2, from: 6, city: 'LOC_CITY_NAME_ULUNDI' },
    ],
    gold: [
      { turn: 18, from: 1, to: 0, amount: 120, duration: 0 },
      { turn: 34, from: 1, to: 0, amount: 260, duration: 0 },
      { turn: 41, from: 1, to: 2, amount: 6, duration: 30 },
      { turn: 47, from: 2, to: 0, amount: 85, duration: 0 },
      { turn: 63, from: 0, to: 2, amount: 9, duration: 30 },
      { turn: 38, from: 5, to: 4, amount: 310, duration: 0 },
      { turn: 52, from: 6, to: 4, amount: 140, duration: 0 },
      { turn: 66, from: 5, to: 6, amount: 5, duration: 30 },
    ],
  })

const KINDS = [
  ['CAMPUS', { 4: 'SEOWON' }],
  ['HOLY_SITE', {}],
  ['THEATER', { 2: 'ACROPOLIS' }],
  ['COMMERCIAL_HUB', {}],
  ['HARBOR', {}],
  ['INDUSTRIAL_ZONE', {}],
  ['ENCAMPMENT', { 6: 'IKANDA' }],
  ['ENTERTAINMENT_COMPLEX', {}],
  ['GOVERNMENT', {}],
  ['AQUEDUCT', {}],
] as const satisfies [string, Record<number, string>][]

/** Cities per slot. The districts of the fourth player can't be matched to one. */
const CITY_COUNTS = [6, 5, 8, 0, 4, 7, 6, 3]

/** Eight players with ten kinds of districts between them, some unique. */
export function manyDistrictsView(): AnalysisView {
  const view = recordedGameView([0, 1, 2, 3, 4, 5, 6, 7], { won: [0, 1, 2, 3], outcome: { type: 'concession' } })
  const districtsOf = (slot: number) =>
    KINDS.flatMap(([family, uniques]: readonly [string, Record<number, string>], kind) =>
      Array.from({ length: slot === 5 ? 1 + (kind % 3) : (slot * 5 + kind * 3 + 1) % 4 }, (_, index) => {
        const built = 20 + kind * 4 + index * 11 + ((slot * 3) % 7)
        return {
          type: civHash(`DISTRICT_${uniques[slot] ?? family}`),
          placed: built - 6,
          built,
          discounted: family === 'AQUEDUCT' ? null : (slot + index) % 3 === 1,
          city: CITY_COUNTS[slot] ? ((kind + index) % CITY_COUNTS[slot]!) + 1 : null,
        }
      }),
    )
  return {
    ...view,
    pace: {
      ...view.pace!,
      players: view.pace!.players.map(player => ({ ...player, districts: districtsOf(player.slot) })),
    },
  }
}
/** The game was played without Civ's logs. */
export const unknownWinnerView = () => recordedGameView([0, 1, 2, 4, 5, 6], { won: [], logs: false })
export const wonDuelView = () =>
  recordedGameView([1, 4], { won: [1], outcome: { type: 'victory', victoryType: 'science' } })
export const capturesView = () =>
  recordedGameView([0, 1, 4, 5], {
    won: [4, 5],
    outcome: { type: 'victory', victoryType: 'domination' },
    captures: [
      { turn: 47, by: 4, from: 1, city: 'LOC_CITY_NAME_SURABAYA' },
      { turn: 58, by: 1, from: 4, city: 'LOC_CITY_NAME_SURABAYA' },
      { turn: 66, by: 5, from: 1, city: 'LOC_CITY_NAME_BANDUNG' },
    ],
  })

export function comparisonView(): AnalysisView {
  const players = GAME.players.slice(0, 4).map((player, slot) => ({
    ...player,
    team: slot < 2 ? 0 : 1,
    leader: slot === 0 ? 'LEADER_LIME_PHOE_AHIRAM' : player.leader,
  }))
  const events = players.flatMap(({ slot }) =>
    [
      { type: 'pantheonChanged', turn: 12 + slot, details: { currentPantheon: civHash('BELIEF_GOD_OF_THE_SEA') } },
      { type: 'governorAssigned', turn: 20 + slot, details: { governorType: civHash('GOVERNOR_THE_EDUCATOR') } },
      {
        type: 'governmentChanged',
        turn: 30 + slot,
        details: { currentGovernment: civHash('GOVERNMENT_CLASSICAL_REPUBLIC') },
      },
      { type: 'ageChanged', turn: 39, details: { currentHasGoldenAge: true, previousHasGoldenAge: false } },
      {
        type: 'cityBuiltItemCompleted',
        turn: 48 + slot,
        details: { itemHash: civHash(`BUILDING_${['PYRAMIDS', 'ORACLE', 'COLOSSEUM', 'PETRA'][slot]}`) },
      },
      {
        type: 'governorAssigned',
        turn: 59 + slot,
        details: { governorType: civHash('GOVERNOR_THE_RESOURCE_MANAGER') },
      },
      {
        type: 'governmentChanged',
        turn: 73 + slot,
        details: { currentGovernment: civHash('GOVERNMENT_MERCHANT_REPUBLIC') },
      },
    ].map(event => ({ ...event, slot, previousTurn: event.turn - 1, evidence: 'snapshot-difference' })),
  )
  return localAnalysisView(
    {
      coverage: { turns: GAME.turns, gaps: [], failed: [] },
      players: players.map(player => ({
        slot: player.slot,
        classification: 'major',
        identities: [
          {
            team: player.team,
            leader: player.leader,
            playerName: player.slot ? ['', 'Mariner', 'River', 'Finch'][player.slot] : null,
          },
        ],
        turns: turns(player),
      })),
      events,
      pace: { ...pace, mode: 'duo', players: players.map(pacePlayer) },
      starts: STARTS.slice(0, 4),
      goldTransfers: [
        { turn: 25, from: 0, to: 1, amount: 90, duration: 0 },
        { turn: 55, from: 2, to: 3, amount: 5, duration: 30 },
      ],
    } as unknown as CivupPostgameReport,
    slot => `Player ${slot + 1}`,
  )
}
const RANKS: RankBand[] = ['gladiator', 'legion', 'gladiator', 'squire', 'elite', 'gladiator', 'legion', 'squire']
const RATING = [14, 18, 11, 9, -16, -12, -19, -8]

/** The same game uploaded from a CivUp match: named players, ranks, the result and rating changes. */
export function uploadedGameView(): AnalysisView {
  const id = (slot: number) => `p-${NAMES[slot]!.toLowerCase()}`
  const winner = GAME.players.find(player => player.slot === YOU)!.team
  return canonicalAnalysisView(
    {
      coverage: { state: 'partial', wholeMatch: 'complete', turns: GAME.turns, gaps: [], failedCaptures: 0 },
      players: GAME.players.map(player => ({
        playerId: id(player.slot),
        slot: player.slot,
        team: player.team,
        rankBand: RANKS[player.slot] ?? null,
        turns: turns(player),
      })),
      events: GAME.events.map(entry => {
        const { slot, ...rest } = event(entry)
        return { ...rest, playerId: id(slot) }
      }),
      goldTransfers: null,
      pace,
    } as never,
    GAME.players.map(player => ({
      playerId: id(player.slot),
      displayName: NAMES[player.slot]!,
      avatarUrl: null,
      team: player.team,
      placement: player.team === winner ? 1 : 2,
      rating: { delta: player.team === winner ? Math.abs(RATING[player.slot]!) : -Math.abs(RATING[player.slot]!) },
    })),
  )
}

const RESOURCES = [
  ['WHEAT', 'bonus'],
  ['STONE', 'bonus'],
  ['DEER', 'bonus'],
  ['SILK', 'luxury'],
  ['TEA', 'luxury'],
  ['HONEY', 'luxury'],
  ['HORSES', 'strategic'],
  ['IRON', 'strategic'],
  ['CATTLE', 'bonus'],
  ['WINE', 'luxury'],
] as const
const WATER = ['river', 'coast', 'river', 'lake', 'none', 'river', 'oasis', 'coast'] as const

/** Made-up starts. */
export const STARTS: StartFacts[] = GAME.players.map(({ slot }) => ({
  seat: slot,
  water: WATER[slot % WATER.length]!,
  hills: slot % 3 !== 1,
  food: 9 + ((slot * 5) % 7),
  production: 5 + ((slot * 3) % 8),
  goodTiles: 4 + (slot % 4),
  chops: slot % 5,
  resources: Array.from({ length: 4 + ((slot * 3) % 7) }, (_, index) => {
    const [type, kind] = RESOURCES[(slot * 3 + index) % RESOURCES.length]!
    return { type: `RESOURCE_${type}`, kind, distance: 1 + (index >> 1) }
  }),
  nearestAlly: 9 + (slot % 4),
  nearestEnemy: 11 + ((slot * 3) % 8),
  naturalWonder: slot === 3 ? 'FEATURE_CRATER_LAKE' : null,
}))

/** The uploaded game as if it came from CivGG, with made-up strength and completion records. */
export function winChanceView(): AnalysisView {
  const column = (player: GamePlayer, metric: string) => player.log[metric]!
  const chance = winProbability({
    game: {
      bbg_version: '7.5.1',
      game_speed: 'GAMESPEED_ONLINE',
      series_turns: GAME.players[0]!.log.turns.filter(turn => turn !== 57 && turn !== 58),
      winner_team: GAME.players[0]!.team,
      has_ai: 0,
      scrapped: false,
    },
    players: GAME.players.map(player => ({
      player_index: player.slot,
      type: 'PLAYER',
      team: player.team!,
      stats: {
        series: Object.fromEntries(
          [...LOG_METRICS, 'militaryStrength'].map(metric => [
            metric,
            column(player, metric === 'militaryStrength' ? 'production' : metric).filter(
              (_, index) => player.log.turns[index] !== 57 && player.log.turns[index] !== 58,
            ),
          ]),
        ),
        milestones: (['tech', 'civic', 'districtEnd'] as const).flatMap(kind =>
          Array.from({ length: 24 }, (_, index) => ({ kind, turn: 4 + index * 3 })),
        ),
      },
    })),
  })
  return { ...uploadedGameView(), ...(chance && { winChance: chance }) }
}

/** Two opposing players of the same game, as a duel without teams. */
export function duelView(): AnalysisView {
  const view = uploadedGameView()
  const you = view.subjects.find(subject => subject.slot === YOU)!
  const other = view.subjects.find(subject => subject.team !== you.team)!
  const subjects = [you, other]
  for (const subject of subjects) subject.team = null
  const keys = new Set(subjects.map(subject => subject.key))
  return {
    ...view,
    subjects,
    events: view.events.filter(entry => keys.has(entry.subjectKey)),
    pace: {
      ...view.pace!,
      mode: 'duel',
      players: view.pace!.players.filter(player => subjects.some(subject => subject.slot === player.slot)),
    },
    starts: STARTS.filter(start => subjects.some(subject => subject.slot === start.seat)).map(start => ({
      ...start,
      nearestAlly: null,
    })),
  }
}

export function bundledBenchmarks(leader: string, mode: BenchmarkMode | null, speed = GAME.speed): Benchmark[] {
  return leaderGuideBenchmarks('LEADER_GITARJA').map(row => ({
    ...row,
    cohort: { ...row.cohort, leader: row.cohort.leader === '*' ? '*' : leader, mode, speed },
  }))
}

export const YOU_LEADER = GAME.players.find(player => player.slot === YOU)!.leader!
