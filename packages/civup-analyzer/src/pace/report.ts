import type { CivReplayTurnSnapshot } from '../civreplay/snapshot.ts'
import type { ScoreWeights } from '../performance-score.ts'
import type { CivupPostgameOptions } from '../postgame-report.ts'
import type { CivupPostgameReport } from '../postgame-types.ts'
import type { SpawnWeights } from '../spawn-weights.ts'
import type { PaceSeries } from './findings.ts'
import type { SavePaceTurn } from './saves.ts'
import type { CivupPaceDistrict, CivupPaceSection } from './section.ts'
import { localStartsAllowed, newestSaveTime } from '../local-saves.ts'
import { collectRatings } from '../player-ratings.ts'
import { playerSpawns } from '../player-spawns.ts'
import { compactPostgameReport } from '../postgame-compact.ts'
import { analyzePostgameReportBytes, zipGameLogs } from '../postgame-report.ts'
import { summarizeParticipants } from '../postgame-summary.ts'
import { startFacts } from '../start-facts.ts'
import { hasOpeningSave, hasSpawnSave } from '../start-types.ts'
import { inferPaceMode } from './benchmarks.ts'
import { createDistrictTracker } from './districts.ts'
import { playerSeries } from './findings.ts'
import { parsePace } from './parser.ts'
import { saveMetrics, savePaceTurn } from './saves.ts'

function collectInputs(source: string, bytes: Uint8Array, options: CivupPostgameOptions) {
  const gameLogs =
    options.gameLogs === undefined && !/\.(json|Civ6Save)$/i.test(source) ? zipGameLogs(bytes) : options.gameLogs
  const saves = new Map<number, SavePaceTurn[]>()
  const districts = createDistrictTracker()
  const report = analyzePostgameReportBytes(source, bytes, {
    ...options,
    gameLogs,
    onSnapshot(snapshot, previous, turn) {
      districts.add(snapshot, previous, turn)
      for (const [slot, row] of savePaceTurn(snapshot, previous, turn, districts)) {
        const rows = saves.get(slot) ?? []
        rows.push(row)
        saves.set(slot, rows)
      }
      options.onSnapshot?.(snapshot, previous, turn)
    },
  })
  const seats = report.players
    .filter(p => p.classification === 'major')
    .map(p => {
      const { slot, leader, civilization, team, isHuman } = p.identities[0]!
      return {
        slot,
        leader,
        civilization,
        team,
        isHuman,
        saves: saves.get(slot) ?? [],
        districts: districts.get(slot),
        points: p.turns.map(({ turn, values }) => ({ turn, ...saveMetrics(values) })),
      }
    })
  return { report, seats, stats: gameLogs?.['Player_Stats.csv'] ?? [] }
}

type PaceOptions = Omit<CivupPostgameOptions, 'includeStarts'>

export function collectPaceInputs(source: string, bytes: Uint8Array, options: PaceOptions) {
  return collectInputs(source, bytes, { ...options, includeStarts: false })
}

export function analyzePaceReportBytes(source: string, bytes: Uint8Array, options: PaceOptions) {
  return analyzePace(collectPaceInputs(source, bytes, options))
}

function analyzePace({ report, seats, stats }: ReturnType<typeof collectInputs>) {
  let rows: ReturnType<typeof parsePace> = []
  try {
    rows = parsePace(stats, seats)
  } catch {
    // An unreadable stats log leaves the save values available.
  }
  const players = seats.map(({ points, saves, ...seat }) => {
    const pace = rows.filter(r => r.slot === seat.slot)
    return Object.assign(seat, { series: playerSeries(saves, points, pace) })
  })
  return { report, players }
}

/** The post-game report with the pace section the match page compares against benchmarks. */
export function analyzePostgameReportWithPace(
  source: string,
  bytes: Uint8Array,
  options: CivupPostgameOptions,
): CivupPostgameReport {
  const { report, players } = analyzePace(collectInputs(source, bytes, options))
  return { ...report, pace: paceSection(report.contexts[0]?.gameSpeed ?? null, players) }
}

interface LocalRecordingOptions {
  civRunning: boolean
  modifiedAt?: number
  unassigned?: boolean
  ignoreLogs?: boolean
  scoreWeights?: ScoreWeights | null
  spawnWeights?: SpawnWeights | null
}

export function analyzeLocalRecording(
  name: string,
  bytes: Uint8Array,
  captureNames?: ReadonlySet<string>,
  desktop?: LocalRecordingOptions,
) {
  return analyzeRecording(name, bytes, captureNames, desktop)
}

export function analyzeRankedReport(
  name: string,
  bytes: Uint8Array,
  weights?: ScoreWeights | null,
  spawnWeights?: SpawnWeights | null,
) {
  return analyzeRecording(name, bytes, undefined, 'ranked', weights, spawnWeights)
}

function analyzeRecording(
  name: string,
  bytes: Uint8Array,
  captureNames: ReadonlySet<string> | undefined,
  desktop: LocalRecordingOptions | 'ranked' | undefined,
  weights?: ScoreWeights | null,
  spawnWeights?: SpawnWeights | null,
) {
  const local = desktop === 'ranked' ? undefined : desktop
  const table = local?.scoreWeights ?? weights
  const ratings = table ? collectRatings(table) : undefined
  let first: CivReplayTurnSnapshot | undefined
  const timestamps: (string | null)[] = []
  const report = analyzePostgameReportWithPace(name, bytes, {
    attemptId: 'local',
    includeStarts: false,
    captureNames,
    gameLogs: local?.ignoreLogs ? null : undefined,
    onSnapshot(snapshot) {
      ratings?.add(snapshot)
      if (!desktop) return
      if (!timestamps.length && (snapshot.gameTurn === 1 || snapshot.gameTurn === 2)) first = snapshot
      timestamps.push(snapshot.timestamp)
    },
  })
  if (!report.coverage.turns.length) throw Error('No readable turns')
  ratings?.finish(report)
  if (!desktop) return { report: compactPostgameReport(report) }
  const newestSaveAt =
    local?.unassigned || report.coverage.failed.length || report.coverage.unnumberedSourceIndexes.length
      ? null
      : newestSaveTime(name, bytes, captureNames, timestamps, local?.modifiedAt)
  if (first && hasOpeningSave(report) && (!local || localStartsAllowed(local.civRunning, newestSaveAt))) {
    const starts = startFacts(first)
    if (starts?.length) report.starts = starts
    if (hasSpawnSave(report)) {
      const spawns = playerSpawns(first, local?.spawnWeights ?? spawnWeights)
      if (spawns?.length) report.spawns = spawns
    }
  }
  // The Saves page lists builds without reading the report.
  const builds = Object.fromEntries([...summarizeParticipants(report)].map(([slot, { build }]) => [slot, build]))
  return { report: compactPostgameReport(report), newestSaveAt, builds }
}

export function paceSection(
  speed: string | null,
  players: readonly {
    slot: number
    leader: string | null
    team: number | null
    isHuman: boolean | null
    series: PaceSeries
    districts?: CivupPaceDistrict[]
  }[],
): CivupPaceSection {
  return {
    speed,
    mode: inferPaceMode(players.map(player => player.team)),
    players: players.map(({ slot, leader, isHuman, series, districts }) => ({
      slot,
      leader,
      isHuman,
      log: series.pace.map(({ turn, metrics }) => ({ turn, metrics })),
      turns: series.turns.map(row => ({
        turn: row.turn,
        mines: row.mines,
        buildersBuilt: row.buildersBuilt,
        builderChargesUsed: row.builderChargesUsed,
        productionPerCitizen: row.productionPerCitizen,
        productionSource: row.productionSource,
      })),
      timings: { ...series.timings },
      ...(districts && { districts }),
    })),
  }
}
