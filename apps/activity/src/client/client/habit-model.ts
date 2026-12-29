// Habits are measures that came out the same way against similar games in at least half of the player's recent games.
// Goals are one such measure with a target over the next few games. Everything here is pure; nothing fills in gaps.
import type { BenchmarkData } from './pace-review'
import type { BenchmarkMode } from './pace/types'
import type { BenchmarkCohort, CivupPaceSection, PaceMetric } from '@civup/analyzer/pace'
import { benchmarkLookup, findingValues, paceSeries, percentile, settledTurns } from '@civup/analyzer/pace'
import { FINDING_ART, isTiming, longEnough, PACE_CHARTS, SOURCE_ORDER, TIMING_ART } from './pace-review'

export const HABIT_GAMES = 20
export const MIN_HABIT_GAMES = 5
export const GOAL_WINDOW = 5
export const GOAL_HITS = 4
const MAX_GOALS = 2
/** New games after which a dismissed goal may be proposed again. */
const DISMISS_GAMES = 10
const MIN_COHORT = 10
const EVEN_BAND = 0.075
const STEP_GAP = 0.25

export interface Measure {
  metric: string
  /** The turn a value is read at, or null when the value is itself a turn. */
  turn: number | null
}

/** One recorded game of the player, reduced to what habits read. */
export interface OwnGame {
  id: string
  key: string
  at: number
  leader: string
  mode: NonNullable<BenchmarkMode>
  speed: string
  values: [metric: string, turn: number | null, value: number][]
}

export interface GameMark extends Measure {
  value: number
  median: number
  tone: 'good' | 'bad' | 'even'
  /** How far on the good (above zero) or bad side, relative to the median. */
  gap: number
}

export interface JudgedGame {
  game: OwnGame
  marks: Map<string, GameMark>
}

export interface Habit extends Measure {
  id: string
  tone: 'good' | 'bad'
  /** The recent games, oldest first. Null where this measure could not be compared. */
  marks: (GameMark | null)[]
  games: number
  hits: number
  /** Medians over the compared games. */
  value: number
  median: number
  gap: number
}

export interface Goal extends Measure {
  mode: OwnGame['mode']
  speed: string
  target: number
  from: number
}

export interface AcceptedGoal extends Goal {
  acceptedAt: number
  /** Games already played when the goal was set; they never count, even when they are analysed again. */
  before: string[]
}

export interface DismissedGoal {
  id: string
  mode: OwnGame['mode']
  speed: string
  at: number
}

export interface GoalProgress {
  games: { key: string; value: number; hit: boolean }[]
  hits: number
  reached: boolean
}

export const measureId = ({ metric, turn }: Measure) => (turn == null ? metric : `${metric}:${turn}`)
export const measureIcon = ({ metric }: Measure) =>
  isTiming(metric)
    ? TIMING_ART[metric].icon
    : (FINDING_ART[metric]?.icon ?? PACE_CHARTS.find(chart => chart.metric === metric)?.icon ?? 'ICON_TURN')

const LOG_TURNS: Partial<Record<PaceMetric, number[]>> = {
  production: [10, 20, 50],
  food: [10, 20],
  science: [50],
  culture: [50],
  cities: [50],
}
/** Set by the game's pace as much as by the player. */
const SHARED_TIMINGS = new Set(['eraChange1', 'eraChange2', 'eraChange3'])

/** Measures a player can decide to do sooner or more often. Only one goal per group is proposed. */
const GOAL_GROUPS: Record<string, string> = {
  firstSettler: 'cities',
  secondCity: 'cities',
  thirdCity: 'cities',
  firstBuilder: 'builders',
  mines: 'builders',
  buildersBuilt: 'builders',
  builderChargesUsed: 'builders',
  firstDistrict: 'districts',
  campus: 'campus',
  library: 'campus',
  university: 'campus',
  governmentPlaza: 'government',
  tier2Government: 'government',
  currency: 'techs',
  industrialization: 'techs',
}

/** Recognises a game from its early turns, so two analyses of one game count once. */
export function paceGameKey(section: CivupPaceSection, slot: number) {
  const own = section.players.find(player => player.slot === slot)
  if (!own) return null
  const humans = section.players.filter(player => player.isHuman).map(player => `${player.slot}${player.leader}`)
  return [slot, section.speed, ...humans, own.timings.firstSettler, own.timings.secondCity].join('|')
}

/** Null for games that can't be compared: too short, no city, AI only, uneven teams, or no leader or speed. */
export function ownGame(id: string, at: number, section: CivupPaceSection, slot: number): OwnGame | null {
  const player = section.players.find(entry => entry.slot === slot)
  const key = paceGameKey(section, slot)
  if (!player?.leader || !key || !section.speed || !section.mode) return null
  if (section.players.filter(entry => entry.isHuman).length < 2) return null
  const settled = settledTurns(player.log.map(row => ({ turn: row.turn, value: row.metrics.cities })))
  if (!longEnough(player) || !settled(player.log.at(-1)?.turn ?? 0)) return null
  const unknownMines = new Set(player.turns.filter(row => row.mines == null).map(row => row.turn))
  const values: OwnGame['values'] = []
  for (const { metric, turn, value } of findingValues(paceSeries(player))) {
    if (metric === 'production' || metric === 'food' || SHARED_TIMINGS.has(metric)) continue
    if (turn != null && !settled(turn)) continue
    if (metric === 'mines' && unknownMines.has(turn!)) continue
    if (isTiming(metric) || metric in FINDING_ART) values.push([metric, turn, value])
  }
  for (const [metric, turns] of Object.entries(LOG_TURNS)) {
    for (const turn of turns) {
      const value = player.log.find(row => row.turn === turn)?.metrics[metric as PaceMetric]
      if (value != null && settled(turn)) values.push([metric, turn, value])
    }
  }
  return { id, key, at, leader: player.leader, mode: section.mode, speed: section.speed, values }
}

/** Newest first, each game once. */
export function distinctGames(games: readonly OwnGame[]) {
  const found = new Map<string, OwnGame>()
  for (const game of games) {
    const other = found.get(game.key)
    const fuller = other && other.values.length >= game.values.length ? other : game
    found.set(game.key, { ...fuller, at: Math.min(game.at, other?.at ?? game.at) })
  }
  return [...found.values()].sort((a, b) => b.at - a.at)
}

const sameKind = (a: Pick<OwnGame, 'mode' | 'speed'>, b: Pick<OwnGame, 'mode' | 'speed'>) =>
  a.mode === b.mode && a.speed === b.speed

/** The latest games of the mode and speed the player has recorded most, newest first. */
export function comparableGames(games: readonly OwnGame[]) {
  const groups = Map.groupBy(distinctGames(games), game => `${game.mode}|${game.speed}`)
  return [...groups.values()].sort((a, b) => b.length - a.length || b[0]!.at - a[0]!.at)[0]?.slice(0, HABIT_GAMES) ?? []
}

/** Compares every measure of one game with games of the same leader where there are enough, otherwise the same mode. */
export function judgeGame(game: OwnGame, data: BenchmarkData): JudgedGame {
  const lookup = benchmarkLookup(data.benchmarks)
  const marks = new Map<string, GameMark>()
  for (const [metric, turn, value] of game.values) {
    let reference: { n: number; p50: number } | undefined
    if (turn != null && LOG_TURNS[metric as PaceMetric]) {
      for (const source of SOURCE_ORDER) {
        const target: BenchmarkCohort = {
          leader: game.leader,
          mode: game.mode,
          rankBand: null,
          speed: game.speed,
          source,
        }
        reference ??= lookup(target, metric as PaceMetric, turn)?.point
      }
    } else {
      reference = data.references.find(
        row =>
          row.metric === metric &&
          row.turn === turn &&
          row.n >= MIN_COHORT &&
          row.cohort.mode === game.mode &&
          row.cohort.speed === game.speed,
      )
    }
    if (!reference || reference.n < MIN_COHORT || (turn ?? reference.p50) <= 2) continue
    const median = reference.p50
    const delta = (value - median) * (turn == null ? -1 : 1)
    const band = Math.abs(median) * EVEN_BAND
    marks.set(measureId({ metric, turn }), {
      metric,
      turn,
      value,
      median,
      tone: delta > band ? 'good' : delta < -band ? 'bad' : 'even',
      gap: delta / Math.max(1, Math.abs(median)),
    })
  }
  return { game, marks }
}

const middle = (values: readonly number[]) =>
  percentile(
    values.toSorted((a, b) => a - b),
    0.5,
  )

/** Worst habits first, then good ones, one per measure. `games` are newest first, as from `comparableGames`. */
export function findHabits(games: readonly JudgedGame[]): Habit[] {
  const timeline = games.slice(0, HABIT_GAMES).toReversed()
  const best = new Map<string, Habit>()
  for (const id of new Set(timeline.flatMap(entry => [...entry.marks.keys()]))) {
    const marks = timeline.map(entry => entry.marks.get(id) ?? null)
    const known = marks.filter(mark => mark != null)
    const bad = known.filter(mark => mark.tone === 'bad').length
    const good = known.filter(mark => mark.tone === 'good').length
    const hits = Math.max(bad, good)
    if (known.length < MIN_HABIT_GAMES || hits * 2 < known.length || bad === good) continue
    const tone = bad > good ? 'bad' : 'good'
    const gap = middle(known.map(mark => mark.gap))
    if (gap === 0 || gap > 0 !== (tone === 'good')) continue
    const { metric, turn } = known[0]!
    const habit: Habit = {
      id,
      metric,
      turn,
      tone,
      marks,
      games: known.length,
      hits,
      value: middle(known.map(mark => mark.value)),
      median: middle(known.map(mark => mark.median)),
      gap,
    }
    const other = best.get(metric)
    if (!other || Math.abs(gap) > Math.abs(other.gap)) best.set(metric, habit)
  }
  return [...best.values()].sort(
    (a, b) => Number(a.tone === 'good') - Number(b.tone === 'good') || Math.abs(b.gap) - Math.abs(a.gap),
  )
}

/** The typical value, or halfway there when the player is far from it. */
export function goalTarget({ value, median, gap, turn }: Pick<Habit, 'value' | 'median' | 'gap' | 'turn'>) {
  const target = Math.round(Math.abs(gap) > STEP_GAP ? (value + median) / 2 : median)
  return turn == null ? Math.min(target, Math.ceil(value) - 1) : Math.max(target, Math.floor(value) + 1)
}

export function proposeGoals(
  habits: readonly Habit[],
  games: readonly OwnGame[],
  accepted: readonly AcceptedGoal[],
  dismissed: readonly DismissedGoal[],
): Goal[] {
  const latest = games[0]
  if (!latest) return []
  const groups = new Set(accepted.filter(goal => sameKind(goal, latest)).map(goal => GOAL_GROUPS[goal.metric]))
  const proposals: Goal[] = []
  for (const habit of habits) {
    if (proposals.length + accepted.length >= MAX_GOALS) break
    const group = GOAL_GROUPS[habit.metric]
    if (habit.tone !== 'bad' || !group || groups.has(group)) continue
    if (
      dismissed.some(
        entry =>
          entry.id === habit.id &&
          sameKind(entry, latest) &&
          games.filter(game => game.at > entry.at).length < DISMISS_GAMES,
      )
    )
      continue
    groups.add(group)
    proposals.push({
      metric: habit.metric,
      turn: habit.turn,
      mode: latest.mode,
      speed: latest.speed,
      target: goalTarget(habit),
      from: habit.value,
    })
  }
  return proposals
}

export const meetsGoal = (goal: Goal, value: number) =>
  goal.turn == null ? value <= goal.target : value >= goal.target

/** Games since the goal was set that recorded its measure, oldest first. */
export function goalGames(goal: AcceptedGoal, games: readonly OwnGame[]): GoalProgress['games'] {
  const before = new Set(goal.before)
  return distinctGames(games)
    .toReversed()
    .flatMap(game => {
      if (!sameKind(goal, game) || game.at <= goal.acceptedAt || before.has(game.key)) return []
      const entry = game.values.find(([metric, turn]) => metric === goal.metric && turn === goal.turn)
      return entry ? [{ key: game.key, value: entry[2], hit: meetsGoal(goal, entry[2]) }] : []
    })
}

/** The latest window of games since the goal was set. It stops at the window that reached the goal. */
export function goalProgress(goal: AcceptedGoal, games: readonly OwnGame[]): GoalProgress {
  const played = goalGames(goal, games)
  for (let end = 1; ; end++) {
    const window = played.slice(Math.max(0, end - GOAL_WINDOW), end)
    const hits = window.filter(game => game.hit).length
    if (hits >= GOAL_HITS || end >= played.length) return { games: window, hits, reached: hits >= GOAL_HITS }
  }
}
