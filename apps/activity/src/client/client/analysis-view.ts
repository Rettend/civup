import type { PlayerIdentity } from './public-data'
import type { ChartSeries } from './statistics-model'
import type { CivupPaceSection, RankBand } from '@civup/analyzer/pace'
import type {
  CivupAnalysisEvent,
  CivupAnalysisMetric,
  CivupPostgameReport,
  FrontContact,
  MilitaryPlayer,
  StartFacts,
  winProbability,
} from '@civup/analyzer/postgame'
import type {
  CompactPublicExternalGameAnalysis,
  GameAnalysisCoverage,
  GameAnalysisMilestone,
  GameAnalysisTurn,
  GameGoldTransfer,
  PublicExternalGame,
  PublicExternalGameAnalysis,
  PublicGameAnalysis,
} from '@civup/session/game-archive'
import type { PublicMatchOutcome } from '@civup/session/public-statistics'
import { CIVUP_REPORT_IMPORT_LIMITS } from '@civup/analyzer/postgame'
import {
  netGoldTurns,
  checkpointTurns,
  reviewPlayers,
  reviewTeam,
  OVERVIEW_METRICS,
} from '@civup/analyzer/review-values'
import { expandPublicExternalGameAnalysis } from '@civup/session/game-archive'
import { governmentType, wonderType } from '../components/stats/game-types'
import { leaderIdForType, leaderNameForType } from './leader-types'
import { leaderTypeName, PACE_CHARTS } from './pace-review'

export { netGoldTurns, checkpointTurns, OVERVIEW_METRICS }

function analysisLeaderName(type: string) {
  return leaderIdForType(type) ? leaderNameForType(type) : (leaderTypeName(type) ?? '')
}

export interface AnalysisSubject {
  key: string
  label: string
  team: number | null
  turns: GameAnalysisTurn[]
  player?: PlayerIdentity
  slot?: number
  rankBand?: RankBand | null
  /** From the CivUp match, when there is one. */
  leaderId?: string | null
  placement?: number | null
  ratingDelta?: number | null
}

export type AnalysisRosterEntry = PlayerIdentity & {
  team: number | null
  leaderId?: string | null
  placement?: number | null
  rating?: { delta: number | null } | null
}

export interface AnalysisView {
  coverage: GameAnalysisCoverage
  subjects: AnalysisSubject[]
  events: (Omit<GameAnalysisMilestone, 'details'> & { subjectKey: string; details: CivupAnalysisEvent['details'] })[]
  /** Gold sent between subjects in deals, or null when no deal log was recorded. */
  transfers: (GameGoldTransfer & { from: string; to: string })[] | null
  pace?: CivupPaceSection
  /** Absent in reports made before starts were read. */
  starts?: StartFacts[]
  /** How a game recorded on this computer ended, when the game reported it. */
  outcome?: PublicMatchOutcome
  military?: { players: MilitaryPlayer[] }
  frontContacts?: FrontContact[]
  /** Only from a CivGG replay. */
  winChance?: ReturnType<typeof winProbability>
}

/** The order of the player buttons. Every list on the game page keeps it, whoever is selected. */
export const playerOrder = (view: AnalysisView) => view.subjects.toSorted((a, b) => (a.team ?? -1) - (b.team ?? -1))

export function netGoldReport<T extends Pick<PublicGameAnalysis, 'players'>>(report: T): T {
  return { ...report, players: report.players.map(player => ({ ...player, turns: netGoldTurns(player.turns) })) }
}

export function canonicalAnalysisView(
  report: Pick<
    PublicGameAnalysis,
    'coverage' | 'players' | 'events' | 'goldTransfers' | 'pace' | 'starts' | 'military' | 'frontContacts'
  >,
  roster: readonly AnalysisRosterEntry[],
): AnalysisView {
  const turns = new Map(report.players.map(player => [player.playerId, netGoldTurns(player.turns)]))
  const slots = new Map(report.players.map(player => [player.playerId, player.slot]))
  return {
    coverage: report.coverage,
    subjects: roster.map(player => ({
      key: player.playerId,
      label: player.displayName,
      team: player.team,
      turns: turns.get(player.playerId) ?? [],
      player,
      slot: slots.get(player.playerId),
      rankBand: report.players.find(row => row.playerId === player.playerId)?.rankBand ?? null,
      get leaderId() {
        return (
          player.leaderId ??
          leaderIdForType(report.pace?.players.find(entry => entry.slot === slots.get(player.playerId))?.leader)
        )
      },
      placement: player.placement ?? null,
      ratingDelta: player.rating?.delta ?? null,
    })),
    events: report.events.map(event => {
      const { playerId, ...milestone } = event
      return { ...milestone, subjectKey: playerId }
    }),
    transfers:
      report.goldTransfers?.map(({ fromPlayerId, toPlayerId, ...transfer }) => ({
        ...transfer,
        from: fromPlayerId,
        to: toPlayerId,
      })) ?? null,
    ...(report.pace && { pace: report.pace }),
    ...(report.starts && { starts: report.starts }),
    ...(report.military && { military: report.military }),
    ...(report.frontContacts && { frontContacts: report.frontContacts }),
  }
}

export function validExternalMetadata(
  value: PublicExternalGame | null | undefined,
  gameId: string,
): value is PublicExternalGame {
  return (
    !!value &&
    value.archiveKind === 'external' &&
    value.gameId === gameId &&
    value.completion === 'uploader-attested' &&
    Number.isFinite(value.contributedAt) &&
    value.contributedAt >= 0 &&
    value.contributedAt <= 8_640_000_000_000_000
  )
}

/** Slot keys are display references, never canonical player/account identities. */
export function externalAnalysisView(
  stored: PublicExternalGameAnalysis | CompactPublicExternalGameAnalysis,
  gameId: string,
  slotLabel: (slot: number) => string,
  showLeaders = true,
): AnalysisView | null {
  if (!validExternalMetadata(stored, gameId) || stored.status !== 'completed') return null
  const report = expandPublicExternalGameAnalysis(stored)
  if (report?.schemaVersion !== 1) return null
  if (
    !Array.isArray(report.slots) ||
    report.slots.length > 64 ||
    !Array.isArray(report.events) ||
    report.events.length > CIVUP_REPORT_IMPORT_LIMITS.events ||
    !Array.isArray(report.coverage?.turns) ||
    report.coverage.turns.length > 1500
  )
    return null
  const slots = new Set<number>()
  for (const subject of report.slots) {
    if (
      !Number.isSafeInteger(subject.slot) ||
      subject.slot < 0 ||
      subject.slot > 63 ||
      slots.has(subject.slot) ||
      subject.identity !== 'unverified' ||
      !Array.isArray(subject.turns) ||
      subject.turns.length > 1500
    )
      return null
    if (subject.team !== null && (!Number.isSafeInteger(subject.team) || subject.team < 0 || subject.team > 63))
      return null
    slots.add(subject.slot)
  }
  if (
    report.coverage.turns.some(
      (turn, index, turns) => !Number.isSafeInteger(turn) || turn < 0 || (index > 0 && turn <= turns[index - 1]!),
    )
  )
    return null
  if (report.events.some(event => !slots.has(event.slot))) return null
  const transfers = report.goldTransfers ?? null
  if (
    transfers &&
    (!Array.isArray(transfers) ||
      transfers.length > 10000 ||
      transfers.some(
        item =>
          !slots.has(item.from) ||
          !slots.has(item.to) ||
          ![item.turn, item.amount, item.duration].every(value => Number.isSafeInteger(value) && value >= 0),
      ))
  )
    return null
  return {
    coverage: report.coverage,
    subjects: report.slots.map(subject => ({
      key: `slot:${subject.slot}`,
      get label() {
        const leader = report.pace?.players.find(entry => entry.slot === subject.slot)?.leader
        return showLeaders && leader ? analysisLeaderName(leader) : slotLabel(subject.slot)
      },
      get leaderId() {
        return showLeaders
          ? leaderIdForType(report.pace?.players.find(entry => entry.slot === subject.slot)?.leader)
          : null
      },
      team: subject.team,
      turns: netGoldTurns(subject.turns),
      slot: subject.slot,
    })),
    events: report.events.map(event => {
      const { slot, ...milestone } = event
      return { ...milestone, subjectKey: `slot:${slot}` }
    }),
    transfers:
      transfers?.map(({ from, to, ...transfer }) => ({ ...transfer, from: `slot:${from}`, to: `slot:${to}` })) ?? null,
    ...(report.pace && { pace: report.pace }),
  }
}

export function viewSeries(
  view: AnalysisView,
  metric: CivupAnalysisMetric,
  selection = 'all',
  teamLabel = '',
): ChartSeries[] {
  const timeline: number[] = []
  for (const turn of [...new Set(view.coverage.turns)].sort((a, b) => a - b)) {
    if (timeline.length && turn > timeline.at(-1)! + 1) timeline.push(turn - 1)
    timeline.push(turn)
  }
  const indexed = new Map(
    view.subjects.map(subject => [subject.key, new Map(subject.turns.map(point => [point.turn, point]))]),
  )
  const points = (keys: string[]): ChartSeries['points'] =>
    timeline.map(turn => {
      const entries = keys.map(key => indexed.get(key)?.get(turn))
      const values = entries.map(entry => entry?.values[metric])
      const missing =
        entries.some(entry => !entry || !['observed', 'partial'].includes(entry.coverage)) ||
        values.some(value => value == null || !Number.isFinite(value))
      return {
        x: turn,
        y: missing ? null : (values as number[]).reduce((sum, value) => sum + value, 0),
        status: missing ? 'missing' : entries.some(entry => entry?.coverage === 'partial') ? 'partial' : 'observed',
      }
    })
  if (selection === 'teams') {
    return [...new Set(view.subjects.map(subject => subject.team).filter((team): team is number => team != null))].map(
      team => ({
        id: `team-${team}`,
        label: `${teamLabel} ${team}`,
        points: points(view.subjects.filter(subject => subject.team === team).map(subject => subject.key)),
      }),
    )
  }
  return view.subjects
    .filter(subject => selection === 'all' || subject.key === selection)
    .map(subject => ({
      id: subject.key,
      label: subject.label,
      team: subject.team,
      leaderId: subject.leaderId,
      points: points([subject.key]),
    }))
}

/** Yields and counts the match page shows, with their game icons. */
export const counted = (turn: GameAnalysisTurn): turn is GameAnalysisTurn & { coverage: 'partial' | 'observed' } =>
  turn.coverage === 'observed' || turn.coverage === 'partial'

/** The value on the last recorded turn at or before `turn`. */
export function valueAt(turns: readonly GameAnalysisTurn[], metric: CivupAnalysisMetric, turn: number): number | null {
  let value: number | null = null
  for (const entry of turns) {
    if (entry.turn > turn) break
    const current = entry.values[metric]
    if (counted(entry) && current != null && Number.isFinite(current)) value = current
  }
  return value
}

export type KeyMomentKind =
  | 'cities-first'
  | 'first-capture'
  | 'first-wonder'
  | 'science-lead'
  | 'culture-lead'
  | 'first-golden-age'
  | 'first-government'

export interface KeyMoment {
  kind: KeyMomentKind
  turn: number
  playerId: string
  /** The chart this moment opens. */
  metric: CivupAnalysisMetric
  /** Cities reached (cities-first). */
  value?: number
  /** Turns before anyone else (cities-first; null when nobody else got there) or turns held (leads). */
  turns?: number | null
  /** Wonder or government type id, when the event names it. */
  item?: string | null
}

const CITY_THRESHOLDS = [15, 12, 10, 8, 6]
/** A lead only counts when it was held this long, and a race when it was won by this much. */
const MIN_LEAD_TURNS = 10
const MIN_RACE_GAP = 3
const MAX_MOMENTS = 6

type MomentReport = Pick<PublicGameAnalysis, 'coverage' | 'players' | 'events'>

function firstTurnReaching(turns: readonly GameAnalysisTurn[], metric: CivupAnalysisMetric, threshold: number) {
  return turns.find(entry => counted(entry) && (entry.values[metric] ?? -Infinity) >= threshold)?.turn ?? null
}

function citiesFirst(report: MomentReport): KeyMoment | null {
  for (const threshold of CITY_THRESHOLDS) {
    const reached = report.players
      .map(player => ({ playerId: player.playerId, turn: firstTurnReaching(player.turns, 'cities', threshold) }))
      .filter((entry): entry is { playerId: string; turn: number } => entry.turn != null)
      .sort((a, b) => a.turn - b.turn)
    const [first, second] = reached
    if (!first) continue
    const gap = second ? second.turn - first.turn : null
    if (gap != null && gap < MIN_RACE_GAP) return null
    return {
      kind: 'cities-first',
      turn: first.turn,
      playerId: first.playerId,
      metric: 'cities',
      value: threshold,
      turns: gap,
    }
  }
  return null
}

/** Who led a yield at the end, and from which turn they stayed on top without a break. */
function leadToEnd(report: MomentReport, metric: CivupAnalysisMetric, kind: KeyMomentKind): KeyMoment | null {
  if (report.players.length < 2) return null
  const turns = [...report.coverage.turns].sort((a, b) => a - b)
  const leaderAt = (turn: number) => {
    const values = report.players
      .map(player => ({ playerId: player.playerId, value: valueAt(player.turns, metric, turn) }))
      .filter((entry): entry is { playerId: string; value: number } => entry.value != null)
      .sort((a, b) => b.value - a.value)
    return values.length >= 2 && values[0]!.value > values[1]!.value ? values[0]!.playerId : null
  }
  const last = turns.at(-1)
  const leader = last == null ? null : leaderAt(last)
  if (!leader || last == null) return null
  let since = last
  for (let index = turns.length - 2; index >= 0; index--) {
    if (leaderAt(turns[index]!) !== leader) break
    since = turns[index]!
  }
  return last - since >= MIN_LEAD_TURNS ? { kind, turn: since, playerId: leader, metric, turns: last - since } : null
}

function firstEvent(
  report: MomentReport,
  kind: KeyMomentKind,
  metric: CivupAnalysisMetric,
  match: (event: MomentReport['events'][number]) => string | null | false,
): KeyMoment | null {
  for (const event of [...report.events].sort((a, b) => a.turn - b.turn)) {
    const item = match(event)
    if (item !== false) return { kind, turn: event.turn, playerId: event.playerId, metric, item }
  }
  return null
}

/**
 * Up to six moments from fixed rules, in turn order: the first player to reach the most cities anyone reached,
 * the first capture, wonder, golden age and government, and science and culture leads held to the end.
 */
export function keyMoments(report: MomentReport): KeyMoment[] {
  const hash = (event: MomentReport['events'][number], key: string) =>
    typeof event.details[key] === 'number' ? (event.details[key] as number) : null
  const moments = [
    citiesFirst(report),
    firstEvent(report, 'first-capture', 'cities', event => event.type === 'cityOwnerChanged' && null),
    firstEvent(report, 'first-wonder', 'production', event =>
      event.type === 'cityBuiltItemCompleted' ? (wonderType(hash(event, 'itemHash'))?.type ?? false) : false,
    ),
    leadToEnd(report, 'science', 'science-lead'),
    leadToEnd(report, 'culture', 'culture-lead'),
    firstEvent(
      report,
      'first-golden-age',
      'culture',
      event =>
        event.type === 'ageChanged' &&
        event.details.currentHasGoldenAge === true &&
        event.details.previousHasGoldenAge !== true &&
        null,
    ),
    firstEvent(
      report,
      'first-government',
      'culture',
      event => event.type === 'governmentChanged' && (governmentType(hash(event, 'currentGovernment'))?.type ?? null),
    ),
  ]
  return moments
    .filter((moment): moment is KeyMoment => !!moment)
    .slice(0, MAX_MOMENTS)
    .sort((a, b) => a.turn - b.turn)
}

/** Civ's stats log and the saves read yields at different points of a turn. This keeps the log's, as the charts do. */
export function withLoggedYields(
  report: CivupPostgameReport,
  players: CivupPostgameReport['players'],
  slot: number,
  turns: GameAnalysisTurn[],
) {
  const logs = new Map(
    report.pace?.players.map(player => [player.slot, new Map(player.log.map(row => [row.turn, row.metrics]))]),
  )
  const complete = (turn: number) =>
    players.every(
      player =>
        logs.get(player.slot)?.has(turn) || player.turns.find(point => point.turn === turn)?.values.science == null,
    )
  return turns.map(point => {
    const logged = logs.get(slot)?.get(point.turn)
    if (!logged || !counted(point) || !complete(point.turn)) return point
    const values = { ...point.values }
    for (const { metric, save } of PACE_CHARTS) if (metric !== 'gold') values[save] = logged[metric] ?? values[save]
    return { ...point, values }
  })
}

/** A game analysed on this computer. Slots are labelled by leader; nothing here is a verified player. */
export function localAnalysisView(report: CivupPostgameReport, slotLabel: (slot: number) => string): AnalysisView {
  const players = reviewPlayers(report)
  const allowed = new Set(players.map(player => player.slot))
  const hasMetrics = players.some(player =>
    player.turns.some(point => Object.values(point.values).some(value => value !== null)),
  )
  return {
    coverage: {
      state: hasMetrics ? 'partial' : 'unavailable',
      wholeMatch: 'unknown',
      turns: report.coverage.turns,
      gaps: report.coverage.gaps,
      failedCaptures: report.coverage.failed.length,
    },
    subjects: players.map(player => {
      const identity = player.identities[0]
      const leader = identity?.leader || report.pace?.players.find(entry => entry.slot === player.slot)?.leader
      const name = identity?.playerName?.trim()
      return {
        key: `slot:${player.slot}`,
        get label() {
          if (name && !name.startsWith('LEADER_')) return name
          const type = leader || name
          return type ? analysisLeaderName(type) : slotLabel(player.slot)
        },
        get leaderId() {
          return leaderIdForType(leader || (name?.startsWith('LEADER_') ? name : null))
        },
        team: reviewTeam(player),
        turns: netGoldTurns(
          withLoggedYields(
            report,
            players,
            player.slot,
            player.turns.map(point => ({ turn: point.turn, coverage: point.coverage, values: point.values })),
          ),
        ),
        slot: player.slot,
      }
    }),
    events: report.events
      .filter(event => allowed.has(event.slot))
      .map(event => ({
        type: event.type,
        turn: event.turn,
        previousTurn: event.previousTurn,
        evidence: event.evidence,
        details: event.details,
        subjectKey: `slot:${event.slot}`,
      })),
    transfers:
      report.goldTransfers
        ?.filter(transfer => allowed.has(transfer.from) && allowed.has(transfer.to))
        .map(({ turn, from, to, amount, duration }) => ({
          turn,
          amount,
          duration,
          from: `slot:${from}`,
          to: `slot:${to}`,
        })) ?? null,
    ...(report.pace && { pace: report.pace }),
    ...(report.starts && { starts: report.starts }),
    ...(report.military && { military: report.military }),
    ...(report.frontContacts && { frontContacts: report.frontContacts }),
  }
}
