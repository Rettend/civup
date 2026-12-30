import type { PaceMetric } from './pace/types.ts'
import type { CivupAnalysisMetric, CivupAnalysisPlayer, CivupPostgameReport } from './postgame-types.ts'
import type { BenchmarkBundle } from './query-benchmarks.ts'
import type { Gap, RequestFor, ReviewAnswer, TurnsAnswer } from './query-types.ts'
import {
  createCohortFinder,
  enough,
  PACE_TIMINGS,
  paceBasis,
  paceSources,
  paceTarget,
  referenceFinder,
  reviewKeywords,
} from './pace-review.ts'
import { referenceCohort } from './pace/benchmarks.ts'
import { CIVUP_ANALYSIS_METRICS } from './postgame-types.ts'
import { bundled, comparison } from './query-benchmarks.ts'
import { highlights } from './query-events.ts'
import { check, integer, list, page, range } from './query-page.ts'
import {
  checkpointTurns,
  OVERVIEW_METRICS,
  netGoldTurns,
  reviewPlayers,
  reviewTeam,
  savedMapName,
} from './review-values.ts'

const overview = OVERVIEW_METRICS.map(entry => entry.metric)

function columns(player: CivupAnalysisPlayer, turns: number[], metrics: readonly CivupAnalysisMetric[]) {
  const points = new Map(
    player.turns.filter(p => p.coverage === 'observed' || p.coverage === 'partial').map(p => [p.turn, p]),
  )
  const rows = netGoldTurns(turns.flatMap(t => points.get(t) ?? []))
  const indexed = new Map(rows.map(p => [p.turn, p.values]))
  return Object.fromEntries(metrics.map(metric => [metric, turns.map(turn => indexed.get(turn)?.[metric] ?? null)]))
}

export function queryTurns(
  report: CivupPostgameReport,
  input: RequestFor<'turns'>['input'],
  slots: Set<number>,
): TurnsAnswer {
  const metrics = list(input.metrics, Object.keys(CIVUP_ANALYSIS_METRICS), 'unknown_metric')
  const inRange = range(input, true)
  const players = report.players.filter(p => slots.has(p.slot))
  return page(report.coverage.turns.filter(inRange), input, (turns, next) => ({
    turns,
    players: players.map(p => ({ slot: p.slot, columns: columns(p, turns, metrics) })),
    next,
  }))
}

function label(value: string | null | undefined) {
  return value && /^[A-Za-z][A-Za-z0-9 _'-]{0,95}$/.test(value) && !/\d{9}|[a-f0-9]{16}/i.test(value) ? value : null
}

async function gaps(
  report: CivupPostgameReport,
  owner: CivupAnalysisPlayer | undefined,
  benchmarks?: BenchmarkBundle,
): Promise<Gap[] | null> {
  const section = report.pace
  const p = section?.players.find(entry => entry.slot === owner?.slot)
  if (!section || !owner || !p || !p.leader || !section.speed) return null
  const data = await bundled(p.leader, section.mode, undefined, benchmarks)
  const basis = paceBasis(p)
  const source = paceSources(data.benchmarks, paceTarget(section, p, basis, 'civup'))[0]
  const target = source ? paceTarget(section, p, basis, source) : null
  const find = createCohortFinder(data.benchmarks)
  const references = referenceFinder(data.references, section, data.benchmarks, target)
  const judged = enough((metric, turn) => {
    if (metric === 'mines' && p.turns.find(t => t.turn === turn)?.mines == null) return null
    const ref = references(metric, turn)
    return ref?.cohort ? ref : null
  })
  const comparable = data.references.some(ref => referenceCohort(ref.cohort, { ...section, leader: p.leader }))
  if (!target && !comparable) return null
  const keywords = reviewKeywords(p, netGoldTurns(owner.turns), target, find, judged)
  const result: Gap[] = []
  for (const k of keywords.sort((a, b) => b.score - a.score)) {
    const ref =
      k.kind === 'chart'
        ? find(target, k.metric as PaceMetric, k.turn)
        : judged(k.metric, k.kind === 'timing' ? null : k.turn)
    if (!ref?.cohort) continue
    result.push({
      metric: k.metric,
      turn: k.turn,
      value: k.value,
      median: k.reference,
      difference: k.value - k.reference,
      tone: k.tone,
      n: 'point' in ref ? ref.point.n : ref.n,
      games: comparison(ref.cohort),
    })
  }
  return result
}

export async function review(
  report: CivupPostgameReport,
  request: RequestFor<'review'>,
  benchmarks?: BenchmarkBundle,
): Promise<ReviewAnswer> {
  const players = reviewPlayers(report)
  const slots = new Set(players.map(p => p.slot))
  const owner = players.find(p => p.slot === request.ownerSlot)
  check(request.ownerSlot == null || owner, 'unknown_player')
  const result = request.result
  if (result != null) {
    check(typeof result === 'object')
    if ('draw' in result) {
      check(result.draw === true)
    } else {
      check(
        Array.isArray(result.winnerSlots) &&
          result.winnerSlots.length &&
          result.winnerSlots.every(s => integer(s) && slots.has(s)),
      )
    }
  }
  const { turns, failed, gaps: holes } = report.coverage
  const checkpoints = checkpointTurns(turns).map(p => p.turn)
  const context = report.contexts[0]
  const map = label(savedMapName(context?.mapFile ?? null))
  const comparisons = await gaps(report, owner, benchmarks)
  const missing: string[] = []
  if (!owner) missing.push('ownerSlot')
  if (!result) missing.push('result')
  if (!map) missing.push('map')
  if (holes.length || failed.length) missing.push('turns')
  if (!report.pace) missing.push('pace')
  if (!report.pace?.players.some(p => p.log.length)) missing.push('statsLog')
  if (comparisons === null) missing.push('comparisons')
  for (const log of ['combat', 'mayhem', 'deals'] as const)
    if (report.logs[log].status !== 'recorded') missing.push(log)
  return {
    map,
    size: label(context?.mapSize),
    speed: label(report.pace?.speed ?? context?.gameSpeed),
    mode: report.pace?.mode ?? null,
    firstTurn: turns[0] ?? null,
    lastTurn: turns.at(-1) ?? null,
    recordedTurns: turns.length,
    ownerSlot: owner?.slot ?? null,
    result:
      result == null ? null : 'draw' in result ? { draw: true } : { winnerSlots: [...new Set(result.winnerSlots)] },
    checkpoints,
    players: players.map(player => {
      const pace = report.pace?.players.find(p => p.slot === player.slot)
      const leader = label(pace?.leader ?? player.identities[0]?.leader)
      const team = reviewTeam(player)
      return {
        slot: player.slot,
        leader,
        team: team === -1 ? null : team,
        values: columns(player, checkpoints, overview),
        milestones: pace
          ? (Object.fromEntries(PACE_TIMINGS.map(key => [key, pace.timings[key] ?? null])) as NonNullable<
              ReviewAnswer['players'][number]['milestones']
            >)
          : null,
      }
    }),
    ...highlights(report, slots),
    gaps: comparisons,
    missing,
    next: null,
  }
}
