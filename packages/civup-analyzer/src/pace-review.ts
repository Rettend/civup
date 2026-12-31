import type {
  Benchmark,
  BenchmarkCohort,
  BenchmarkPoint,
  CivupPacePlayer,
  CivupPaceSection,
  Finding,
  PaceMetric,
  RankBand,
  ShippedCohort,
} from './pace/index.ts'
import type { ReviewTurn as GameAnalysisTurn } from './review-values.ts'
import {
  ALL_LEADERS,
  benchmarkLookup,
  detectFindings,
  FIRST_JUDGED_END,
  findingValues,
  isTeamMode,
  ownLeaderOnly,
  percentile,
  paceComparison,
  paceSeries,
  recordingEnd,
  referenceCohort,
  settledTurns,
} from './pace/index.ts'
export { DISCOUNT_FAMILIES, DISTRICT_TIMINGS, districtFamily, districtUnlock, unlockLeadsTo } from './pace/districts.ts'

/** Players' gold is after upkeep and only CivGG's benchmarks are too, so gold from any other source is left out. */
export function comparableBenchmarks(benchmarks: readonly Benchmark[]) {
  return benchmarks.filter(benchmark => benchmark.metric !== 'gold' || benchmark.cohort.source === 'civgg')
}

export type PaceBasis = 'log' | 'save'
export type PaceColor = 'green' | 'gray' | 'red' | null

/** The yields and counts the pace charts show, with the save column used when a game has no stats log. */
export const PACE_CHARTS = [
  { metric: 'production', icon: 'ICON_PRODUCTION', save: 'production' },
  { metric: 'science', icon: 'ICON_SCIENCE', save: 'science' },
  { metric: 'culture', icon: 'ICON_CULTURE', save: 'culture' },
  { metric: 'food', icon: 'ICON_FOOD', save: 'food' },
  { metric: 'gold', icon: 'ICON_GOLD', save: 'goldIncome' },
  { metric: 'faith', icon: 'ICON_FAITH', save: 'faithIncome' },
  { metric: 'population', icon: 'ICON_CITIZEN', save: 'population' },
  { metric: 'cities', icon: 'ICON_CAPITAL', save: 'cities' },
] as const satisfies readonly { metric: PaceMetric; icon: string; save: keyof GameAnalysisTurn['values'] }[]
export type PaceChartMetric = (typeof PACE_CHARTS)[number]['metric']

/** Timings in the order a game usually reaches them. */
export const PACE_TIMINGS = [
  'firstSettler',
  'secondCity',
  'firstBuilder',
  'thirdCity',
  'firstDistrict',
  'fourthCity',
  'currency',
  'eraChange1',
  'goldenAge1',
  'governmentPlaza',
  'campus',
  'holySite',
  'theater',
  'commercialHub',
  'harbor',
  'encampment',
  'industrialZone',
  'entertainmentComplex',
  'waterPark',
  'aqueduct',
  'preserve',
  'diplomaticQuarter',
  'dam',
  'library',
  'tier2Government',
  'feudalism',
  'eraChange2',
  'university',
  'eraChange3',
  'industrialization',
  'neighborhood',
  'canal',
  'aerodrome',
  'spaceport',
] as const

export interface BenchmarkReference {
  cohort: Pick<ShippedCohort, 'leader' | 'mode' | 'rankBand' | 'speed' | 'source'>
  metric: string
  turn: number | null
  n: number
  p25: number
  p50: number
  /** Null when too few players got there before their game ended. */
  p75: number | null
}

export interface BenchmarkData {
  benchmarks: Benchmark[]
  references: BenchmarkReference[]
}

export const SOURCE_ORDER: BenchmarkCohort['source'][] = ['civup', 'civgg', 'archive']
export const MIN_GAMES = 10

/** Stats log rows when they cover at least half of the recorded turns; otherwise the save's city sums. */
export function paceBasis(player: CivupPacePlayer): PaceBasis {
  return player.log.length && player.log.length * 2 >= player.turns.length ? 'log' : 'save'
}

export function paceValues(
  player: CivupPacePlayer,
  turns: readonly GameAnalysisTurn[],
  basis: PaceBasis,
  metric: PaceChartMetric,
): { turn: number; value: number | null }[] {
  // Civ's stats log has no upkeep, so gold always comes from the save.
  if (basis === 'log' && metric !== 'gold')
    return player.log.map(row => ({ turn: row.turn, value: row.metrics[metric] ?? null }))
  const column = PACE_CHARTS.find(entry => entry.metric === metric)!.save
  const fallback = new Map(metric === 'gold' ? [] : player.log.map(row => [row.turn, row.metrics[metric]] as const))
  return turns.map(point => {
    const saved = point.coverage === 'observed' || point.coverage === 'partial' ? point.values[column] : null
    return { turn: point.turn, value: saved ?? fallback.get(point.turn) ?? null }
  })
}

export function valueAtTurn(points: readonly { turn: number; value: number | null }[], turn: number) {
  return points.find(point => point.turn === turn)?.value ?? null
}

/** Whether the player had a city by a turn. */
export function citySettled(player: CivupPacePlayer, turns: readonly GameAnalysisTurn[]) {
  return settledTurns(paceValues(player, turns, paceBasis(player), 'cities'))
}

export const longEnough = (player: CivupPacePlayer) => recordingEnd(paceSeries(player)) >= FIRST_JUDGED_END

const sameCohort = (a: BenchmarkCohort, b: BenchmarkCohort) =>
  a.army === b.army &&
  a.leader === b.leader &&
  a.mode === b.mode &&
  a.rankBand === b.rankBand &&
  a.speed === b.speed &&
  a.source === b.source &&
  a.estimate === b.estimate &&
  (a.basis ?? 'log') === (b.basis ?? 'log')

export function paceTarget(
  section: CivupPaceSection,
  player: CivupPacePlayer,
  basis: PaceBasis,
  source: BenchmarkCohort['source'],
  rankBand: RankBand | null = null,
): BenchmarkCohort | null {
  if (!player.leader || !section.speed) return null
  return {
    leader: player.leader,
    mode: section.mode,
    rankBand,
    speed: section.speed,
    source,
    ...(basis === 'save' && { basis: 'save' as const }),
  }
}

// CivGG's turn T is the result of that turn, recorded in the T+1 save. Timing references already use save turns.
function reviewBenchmarks(benchmarks: readonly Benchmark[]) {
  return comparableBenchmarks(benchmarks).map(b =>
    b.cohort.source === 'civgg' && !b.cohort.basis && isTeamMode(b.cohort.mode)
      ? {
          ...b,
          cohort: { ...b.cohort, basis: 'save' as const },
          points: b.points.map(point => ({ ...point, turn: point.turn + 1 })),
        }
      : b,
  )
}

function reviewTarget(target: BenchmarkCohort) {
  return target.source === 'civgg' && ownLeaderOnly(target) ? { ...target, basis: 'save' as const } : target
}

/** Sources that have a comparable series for this player. */
export function paceSources(benchmarks: readonly Benchmark[], target: Omit<BenchmarkCohort, 'source'> | null) {
  if (!target) return []
  const found = new Set(
    comparableBenchmarks(benchmarks)
      .filter(
        b =>
          b.cohort.speed === target.speed &&
          ((b.cohort.basis ?? 'log') === (target.basis ?? 'log') ||
            (ownLeaderOnly(target) && b.cohort.source === 'civgg')) &&
          (ownLeaderOnly(target)
            ? b.cohort.leader === target.leader && b.cohort.mode === target.mode
            : b.cohort.leader === target.leader || (b.cohort.leader === ALL_LEADERS && b.cohort.mode === target.mode)),
      )
      .map(b => b.cohort.source),
  )
  return SOURCE_ORDER.filter(source => found.has(source))
}

export interface CohortSeries {
  cohort: BenchmarkCohort
  /** Only turns with enough samples. */
  points: BenchmarkPoint[]
  /** The point at the selected turn. */
  point: BenchmarkPoint
}

/** The most specific cohort with enough samples at the turn, and its whole series. */
export function createCohortFinder(benchmarks: readonly Benchmark[]) {
  const comparable = reviewBenchmarks(benchmarks)
  const lookup = benchmarkLookup(comparable)
  return (target: BenchmarkCohort | null, metric: PaceMetric, turn: number): CohortSeries | null => {
    if (!target) return null
    const hit = lookup(reviewTarget(target), metric, turn)
    if (!hit) return null
    const series = comparable.find(b => b.metric === metric && sameCohort(b.cohort, hit.cohort))
    return {
      cohort: hit.cohort,
      point: hit.point,
      points: (series?.points ?? [hit.point]).filter(point => point.n >= MIN_GAMES),
    }
  }
}

export function compareValue(value: number | null, point: BenchmarkPoint | null | undefined) {
  if (value == null || !point) return null
  const { difference, color } = paceComparison(value, point)
  return { difference, color: color as PaceColor }
}

/** Earlier is better: a turn more than 7.5% before the median is green. */
export function compareTurn(turn: number | null, median: number | null): PaceColor {
  if (turn == null || median == null) return null
  const band = Math.abs(median) * 0.075
  return turn < median - band ? 'green' : turn > median + band ? 'red' : 'gray'
}

export function referenceFinder(
  references: readonly BenchmarkReference[],
  section: CivupPaceSection,
  benchmarks: readonly Benchmark[] = [],
  target: BenchmarkCohort | null = null,
) {
  const team = isTeamMode(section.mode)
  const lookup = benchmarkLookup(reviewBenchmarks(benchmarks))
  const humans = section.players.filter(p => p.isHuman).map(p => findingValues(paceSeries(p)))
  return (metric: string, turn: number | null) => {
    if (
      target &&
      turn !== null &&
      (metric === 'production' || metric === 'food') &&
      (target.basis !== 'save' || team)
    ) {
      for (const source of new Set([target.source, ...SOURCE_ORDER])) {
        const match = lookup(reviewTarget({ ...target, source }), metric, turn)
        if (match) return { ...match.point, metric, cohort: match.cohort }
      }
    }
    const found = references.flatMap(reference => {
      if (reference.metric !== metric || reference.turn !== turn || reference.n < MIN_GAMES) return []
      const cohort = referenceCohort(reference.cohort, { ...section, leader: target?.leader })
      return cohort ? [{ ...reference, cohort }] : []
    })
    const best = found.find(reference => reference.cohort.leader !== ALL_LEADERS) ?? found[0]
    if (best) return best
    if (team) return null
    const values = humans
      .flatMap(rows => rows.filter(row => row.metric === metric && row.turn === turn).map(row => row.value))
      .sort((a, b) => a - b)
    if (values.length < 2) return null
    return {
      metric,
      turn,
      n: values.length,
      p25: percentile(values, 0.25),
      p50: percentile(values, 0.5),
      p75: percentile(values, 0.75),
      cohort: null,
    }
  }
}

export interface TimingRow {
  id: (typeof PACE_TIMINGS)[number]
  turn: number | null
  reference: ReturnType<ReturnType<typeof referenceFinder>>
  difference: number | null
  color: PaceColor
}

export function timingRows(
  player: CivupPacePlayer,
  find: ReturnType<typeof referenceFinder>,
  lastTurn: number,
): TimingRow[] {
  return PACE_TIMINGS.flatMap(id => {
    const turn = player.timings[id] ?? null
    const reference = find(id, null)
    // Older analyses have no districts and never looked for many of these steps.
    if (turn == null && (!player.districts || !reference || reference.p50 > lastTurn)) return []
    return [
      {
        id,
        turn,
        reference,
        difference: turn != null && reference ? turn - reference.p50 : null,
        color: compareTurn(turn, reference?.p50 ?? null),
      },
    ]
  })
}

/** Worst first, one per measure; neutral findings are left out. */
export function paceFindings(
  player: CivupPacePlayer,
  turns: readonly GameAnalysisTurn[],
  find: ReturnType<typeof referenceFinder>,
  limit = 5,
): Finding[] {
  const seen = new Set<string>()
  return detectFindings(
    paceSeries(player),
    (metric, turn) => {
      const reference = find(metric, turn)
      return reference ? { reference: reference.p50, referenceKind: 'cohort-p50' } : null
    },
    citySettled(player, turns),
  )
    .filter(finding => {
      if (finding.severity === 'neutral' || seen.has(finding.id)) return false
      seen.add(finding.id)
      return true
    })
    .slice(0, limit)
}

export type TimingLane = 'expansion' | 'districts' | 'science' | 'government'

/** Game art and timeline lane for each timing. */
export const TIMING_ART: Record<(typeof PACE_TIMINGS)[number], { icon: string; lane: TimingLane }> = {
  firstSettler: { icon: 'ICON_UNIT_SETTLER_PORTRAIT', lane: 'expansion' },
  secondCity: { icon: 'ICON_CAPITAL', lane: 'expansion' },
  firstBuilder: { icon: 'ICON_UNIT_BUILDER_PORTRAIT', lane: 'expansion' },
  thirdCity: { icon: 'ICON_CAPITAL', lane: 'expansion' },
  fourthCity: { icon: 'ICON_CAPITAL', lane: 'expansion' },
  firstDistrict: { icon: 'ICON_DISTRICT', lane: 'districts' },
  governmentPlaza: { icon: 'ICON_DISTRICT_GOVERNMENT', lane: 'districts' },
  campus: { icon: 'ICON_DISTRICT_CAMPUS', lane: 'districts' },
  holySite: { icon: 'ICON_DISTRICT_HOLY_SITE', lane: 'districts' },
  theater: { icon: 'ICON_DISTRICT_THEATER', lane: 'districts' },
  commercialHub: { icon: 'ICON_DISTRICT_COMMERCIAL_HUB', lane: 'districts' },
  harbor: { icon: 'ICON_DISTRICT_HARBOR', lane: 'districts' },
  encampment: { icon: 'ICON_DISTRICT_ENCAMPMENT', lane: 'districts' },
  industrialZone: { icon: 'ICON_DISTRICT_INDUSTRIAL_ZONE', lane: 'districts' },
  entertainmentComplex: { icon: 'ICON_DISTRICT_ENTERTAINMENT_COMPLEX', lane: 'districts' },
  waterPark: { icon: 'ICON_DISTRICT_WATER_ENTERTAINMENT_COMPLEX', lane: 'districts' },
  aqueduct: { icon: 'ICON_DISTRICT_AQUEDUCT', lane: 'districts' },
  preserve: { icon: 'ICON_DISTRICT_PRESERVE', lane: 'districts' },
  diplomaticQuarter: { icon: 'ICON_DISTRICT_DIPLOMATIC_QUARTER', lane: 'districts' },
  neighborhood: { icon: 'ICON_DISTRICT_NEIGHBORHOOD', lane: 'districts' },
  dam: { icon: 'ICON_DISTRICT_DAM', lane: 'districts' },
  canal: { icon: 'ICON_DISTRICT_CANAL', lane: 'districts' },
  aerodrome: { icon: 'ICON_DISTRICT_AERODROME', lane: 'districts' },
  spaceport: { icon: 'ICON_DISTRICT_SPACEPORT', lane: 'districts' },
  currency: { icon: 'ICON_TECH_CURRENCY', lane: 'science' },
  library: { icon: 'ICON_BUILDING_LIBRARY', lane: 'science' },
  university: { icon: 'ICON_BUILDING_UNIVERSITY', lane: 'science' },
  industrialization: { icon: 'ICON_TECH_INDUSTRIALIZATION', lane: 'science' },
  feudalism: { icon: 'ICON_CIVIC_FEUDALISM', lane: 'government' },
  tier2Government: { icon: 'ICON_GOVERNMENT', lane: 'government' },
  eraChange1: { icon: 'ICON_GLORY_NORMAL_AGE', lane: 'government' },
  goldenAge1: { icon: 'ICON_GLORY_GOLDEN_AGE', lane: 'government' },
  eraChange2: { icon: 'ICON_GLORY_NORMAL_AGE', lane: 'government' },
  eraChange3: { icon: 'ICON_GLORY_NORMAL_AGE', lane: 'government' },
}

export const isTiming = (id: string): id is (typeof PACE_TIMINGS)[number] => id in TIMING_ART

/** Measures the analyzer judges on single turns, read from the per-turn pace rows. */
export const FINDING_ART: Record<string, { icon: string; count: boolean }> = {
  production: { icon: 'ICON_PRODUCTION', count: false },
  food: { icon: 'ICON_FOOD', count: false },
  mines: { icon: 'ICON_IMPROVEMENT_MINE', count: true },
  buildersBuilt: { icon: 'ICON_UNIT_BUILDER_PORTRAIT', count: true },
  productionPerCitizen: { icon: 'ICON_CITIZEN', count: false },
  builderChargesUsed: { icon: 'ICON_UNIT_BUILDER', count: true },
}

/** One verdict for the post-game header: a finding, a timing, or a yield far from the median at the last turn. */
export interface PaceKeyword {
  id: string
  kind: 'finding' | 'timing' | 'chart'
  /** The measure: a finding id, a timing id or a chart metric. */
  metric: string
  icon: string
  tone: 'good' | 'bad'
  turn: number
  /** The first turn of a ten-turn window, for builder charges. */
  from?: number
  value: number
  reference: number
  score: number
}

const relative = (value: number, reference: number) => Math.abs(value - reference) / Math.max(1, Math.abs(reference))

export function findingKeyword(finding: Finding): PaceKeyword | null {
  if (finding.severity === 'neutral' || finding.turn == null) return null
  const timing = isTiming(finding.id)
  const art = timing ? TIMING_ART[finding.id as keyof typeof TIMING_ART] : FINDING_ART[finding.id]
  if (!art) return null
  const color = timing ? compareTurn(finding.value, finding.reference) : null
  if (timing && color !== 'green' && color !== 'red') return null
  return {
    id: `${finding.id}:${finding.turn}`,
    kind: timing ? 'timing' : 'finding',
    metric: finding.id,
    icon: art.icon,
    tone: timing ? (color === 'green' ? 'good' : 'bad') : finding.severity,
    turn: finding.turn,
    ...(finding.id === 'builderChargesUsed' && { from: finding.turn - 9 }),
    value: finding.value,
    reference: finding.reference,
    score: relative(finding.value, finding.reference),
  }
}

/** The strongest verdicts: up to two good ones first, then up to three bad ones. */
export function pickKeywords(candidates: readonly (PaceKeyword | null)[], good = 2, bad = 3): PaceKeyword[] {
  const seen = new Set<string>()
  const ranked = candidates
    .filter((entry): entry is PaceKeyword => entry != null)
    .sort((a, b) => b.score - a.score)
    .filter(entry => !seen.has(entry.metric) && seen.add(entry.metric))
  return [
    ...ranked.filter(entry => entry.tone === 'good').slice(0, good),
    ...ranked.filter(entry => entry.tone === 'bad').slice(0, bad),
  ]
}

/** The player's own per-turn line behind a finding. */
export function findingLine(player: CivupPacePlayer, metric: string): { turn: number; value: number }[] {
  if (metric === 'production' || metric === 'food') {
    return player.log.flatMap(row =>
      row.metrics[metric] == null ? [] : [{ turn: row.turn, value: row.metrics[metric]! }],
    )
  }
  const key = metric as 'mines' | 'buildersBuilt' | 'productionPerCitizen' | 'builderChargesUsed'
  return player.turns.flatMap(row => {
    const value = (row as unknown as Record<string, number | null | undefined>)[key]
    return value == null ? [] : [{ turn: row.turn, value }]
  })
}

/** "Eleanor England" from "LEADER_ELEANOR_ENGLAND", for games without a CivUp draft. */
export function leaderTypeName(type: string | null | undefined) {
  if (!type) return null
  return type
    .replace(/^LEADER_/, '')
    .replace(/^(?:LIME_[A-Z0-9]+|JFD|SUK|MER|CVS|LL)_/, '')
    .toLowerCase()
    .split('_')
    .filter(Boolean)
    .map(word => word[0]!.toUpperCase() + word.slice(1))
    .join(' ')
}

export function enough(find: ReturnType<typeof referenceFinder>): ReturnType<typeof referenceFinder> {
  return (metric, turn) => {
    const reference = find(metric, turn)
    return reference && reference.n >= MIN_GAMES ? reference : null
  }
}

export function reviewKeywords(
  player: CivupPacePlayer,
  turns: readonly GameAnalysisTurn[],
  target: BenchmarkCohort | null,
  finder: ReturnType<typeof createCohortFinder>,
  judged: ReturnType<typeof referenceFinder>,
) {
  const basis = paceBasis(player)
  const settled = citySettled(player, turns)

  if (!longEnough(player)) return []
  const yields = PACE_CHARTS.map(chart => {
    const values = paceValues(player, turns, basis, chart.metric)
    const turn = values.findLast(point => point.value != null)?.turn
    if (turn == null || !settled(turn)) return null
    const value = valueAtTurn(values, turn)!
    const point = finder(target, chart.metric, turn)?.point
    const color = compareValue(value, point)?.color
    // Net gold can be zero or less, which is never praised.
    if (!point || (color !== 'green' && color !== 'red') || (color === 'green' && value <= 0)) return null
    // Typical net gold can sit near zero, so gold is also measured against the spread of typical games.
    const spread = chart.metric === 'gold' ? point.p75 - point.p25 : 0
    return {
      id: `${chart.metric}:${turn}`,
      kind: 'chart' as const,
      metric: chart.metric,
      icon: chart.icon,
      tone: color === 'green' ? ('good' as const) : ('bad' as const),
      turn,
      value,
      reference: point.p50,
      score: Math.abs(value - point.p50) / Math.max(1, Math.abs(point.p50), spread),
    }
  })
  return pickKeywords([...paceFindings(player, turns, judged, 40).map(findingKeyword), ...yields])
}
