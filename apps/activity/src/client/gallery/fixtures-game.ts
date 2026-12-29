import type { AnalysisView } from '../client/analysis-view'
import type { Benchmark, BenchmarkMode, LivePace } from '../client/pace/types'
import type { CivupPacePlayer, CivupPaceSection, RankBand } from '@civup/analyzer/pace'
import type { CivupPostgameReport, StartFacts } from '@civup/analyzer/postgame'
import { winProbability } from '@civup/analyzer/postgame'
import { canonicalAnalysisView, localAnalysisView } from '../client/analysis-view'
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
  const values = { cities, population, production, science: curve(2, 0.6), culture: curve(1, 0.5), food: curve(5, 1) }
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
  } as CivupPacePlayer
}

function turns(player: GamePlayer) {
  return GAME.turns.map((turn, index) => ({
    turn,
    coverage: 'observed' as const,
    values: {
      ...Object.fromEntries(Object.entries(player.values).map(([key, column]) => [key, column[index] ?? null])),
      maintenance: Math.round(turn ** 2 / 80),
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
  const subjects = [you, other].map(subject => ({ ...subject, team: null }))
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
