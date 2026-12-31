import type { CivupAnalysisMetric, CivupGameLog, CivupLogCoverage, CivupPostgameReport } from './postgame-types.ts'
import { validMilitary } from './military-validation.ts'
import { unpackPace } from './pace/section.ts'
import { expandCompactReport } from './postgame-compact.ts'
import { buildAnalysisTeams } from './postgame-teams.ts'
import {
  RATING_PARTS,
  EVENT_TYPES,
  CIVUP_ANALYSIS_METRICS,
  CIVUP_LATER_METRICS,
  CIVUP_LOG_METRICS,
} from './postgame-types.ts'
import { hasOpeningSave, validSpawns, validStarts } from './start-types.ts'

export const GAME_DETAIL_LOGS: ReadonlySet<string> = new Set([
  'CombatLog.csv',
  'AI_MayhemTracker.csv',
  'City_BuildQueue.csv',
  'DiplomacyDeals.log',
])

export const CIVUP_REPORT_IMPORT_LIMITS = {
  bytes: 32 * 1024 * 1024,
  stringLength: 4096,
  turns: 4096,
  players: 64,
  events: 100_000,
  transfers: 10_000,
} as const

export * from './postgame-types.ts'
export * from './postgame-compact.ts'
export * from './postgame-summary.ts'
export * from './win-probability.ts'

export interface CivupAnalysisSeriesPoint {
  turn: number
  value: number | null
}

/** Includes null break points for absent players and missing turns; never fills forward. */
export function analysisSeries(
  report: CivupPostgameReport,
  metric: CivupAnalysisMetric,
  subject: { slot: number } | { team: number },
): CivupAnalysisSeriesPoint[] {
  const points =
    'slot' in subject
      ? report.players.find(player => player.slot === subject.slot)?.turns
      : report.teams.find(team => team.team === subject.team)?.turns
  const byTurn = new Map(points?.map(point => [point.turn, point.values[metric]]) ?? [])
  const series: CivupAnalysisSeriesPoint[] = []
  let previous: number | null = null
  for (const turn of report.coverage.turns) {
    if (previous != null && turn > previous + 1) series.push({ turn: previous + 1, value: null })
    series.push({ turn, value: byTurn.get(turn) ?? null })
    previous = turn
  }
  return series
}

/** Descriptive same-turn sample only; not a percentile, performance score, or RP. */
export function compareAnalysisPlayersAtTurn(report: CivupPostgameReport, metric: CivupAnalysisMetric, turn: number) {
  const players = report.players.filter(player => player.classification === 'major')
  const values = players.map(player => {
    const point = player.turns.find(candidate => candidate.turn === turn)
    return { slot: player.slot, value: point?.identity == null ? null : point.values[metric] }
  })
  const observed = values.filter((item): item is { slot: number; value: number } => item.value != null)
  return {
    baseline: 'within-match' as const,
    turn,
    metric,
    unit: CIVUP_ANALYSIS_METRICS[metric].unit,
    values,
    sampleSlots: observed.map(item => item.slot),
    missingSlots: values.filter(item => item.value == null).map(item => item.slot),
    mean: observed.length ? observed.reduce((sum, item) => sum + item.value, 0) / observed.length : null,
  }
}

/** Validate local report imports before rendering them. Accepts the full and the compact form. This establishes no authority. */
export function parsePostgameReport(value: unknown, options?: { ignoreUnknownFields?: boolean }): CivupPostgameReport {
  const invalid = () => {
    throw new Error('This file is not a supported CivUp game analysis report.')
  }
  if (typeof value === 'string') {
    if (
      value.length > CIVUP_REPORT_IMPORT_LIMITS.bytes ||
      new TextEncoder().encode(value).byteLength > CIVUP_REPORT_IMPORT_LIMITS.bytes
    )
      return invalid()
    try {
      value = JSON.parse(value)
    } catch {
      return invalid()
    }
  }
  if (!withinImportBounds(value)) return invalid()
  const compact = value != null && typeof value === 'object' && (value as Record<string, unknown>).schemaVersion === 2
  if (compact) {
    try {
      value = expandCompactReport(value as Record<string, unknown>, options?.ignoreUnknownFields)
    } catch {
      return invalid()
    }
  }
  value = withLogDefaults(value, compact)
  const object = (candidate: unknown): candidate is Record<string, unknown> =>
    candidate != null && typeof candidate === 'object' && !Array.isArray(candidate)
  const integer = (candidate: unknown): candidate is number =>
    typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
  const nullableString = (candidate: unknown) => candidate === null || typeof candidate === 'string'
  const nullableBoolean = (candidate: unknown) => candidate === null || typeof candidate === 'boolean'
  const hash = (candidate: unknown) => typeof candidate === 'string' && /^[a-f0-9]{64}$/.test(candidate)
  const uniqueIntegers = (candidate: unknown): candidate is number[] =>
    Array.isArray(candidate) && candidate.every(integer) && new Set(candidate).size === candidate.length
  const keys = (candidate: Record<string, unknown>, allowed: string[]) => {
    for (const key of Object.keys(candidate)) {
      if (allowed.includes(key)) continue
      if (!options?.ignoreUnknownFields) return false
      delete candidate[key]
    }
    return true
  }
  if (
    !object(value) ||
    !keys(value, [
      'tool',
      'kind',
      'schemaVersion',
      'analysisVersion',
      'generatedAt',
      'attempt',
      'source',
      'contexts',
      'metrics',
      'coverage',
      'captures',
      'players',
      'teams',
      'events',
      'logs',
      'goldTransfers',
      'military',
      'frontContacts',
      'ratings',
      'spawns',
      'pace',
      'starts',
      'performance',
    ]) ||
    value.tool !== 'civup-analyzer' ||
    value.kind !== 'postgame-analysis' ||
    value.schemaVersion !== 1 ||
    value.analysisVersion !== 1
  )
    return invalid()
  if (
    !object(value.attempt) ||
    !keys(value.attempt, ['id', 'authority']) ||
    typeof value.attempt.id !== 'string' ||
    !value.attempt.id.trim() ||
    value.attempt.authority !== 'local-unverified'
  )
    return invalid()
  if (
    !object(value.source) ||
    !keys(value.source, ['kind', 'sha256', 'byteLength', 'parserVersion', 'inputSchemaVersion']) ||
    !hash(value.source.sha256) ||
    !integer(value.source.byteLength) ||
    !['save', 'autosave-zip', 'snapshot-timeline'].includes(String(value.source.kind)) ||
    typeof value.source.parserVersion !== 'string' ||
    (value.source.inputSchemaVersion !== null && !integer(value.source.inputSchemaVersion))
  )
    return invalid()
  if (
    !object(value.coverage) ||
    !keys(value.coverage, [
      'state',
      'wholeMatch',
      'turns',
      'gaps',
      'failed',
      'unnumberedSourceIndexes',
      'duplicateSnapshots',
      'excludedSlots',
    ]) ||
    !['partial', 'unavailable'].includes(String(value.coverage.state)) ||
    value.coverage.wholeMatch !== 'unknown' ||
    !uniqueIntegers(value.coverage.turns)
  )
    return invalid()
  const turns = value.coverage.turns
  if (turns.length > CIVUP_REPORT_IMPORT_LIMITS.turns) return invalid()
  const turnSet = new Set(turns)
  if (turns.some((turn, index) => index > 0 && turn <= turns[index - 1]!)) return invalid()
  if (
    !object(value.performance) ||
    !keys(value.performance, ['status', 'reason']) ||
    value.performance.status !== 'unavailable' ||
    value.performance.reason !== 'not-calibrated'
  )
    return invalid()
  if (typeof value.generatedAt !== 'string' || !Number.isFinite(Date.parse(value.generatedAt))) return invalid()
  const logs = value.logs
  if (!object(logs) || !keys(logs, ['combat', 'mayhem', 'deals'])) return invalid()
  const logCoverage = (coverage: unknown, extra: string[] = []) =>
    object(coverage) &&
    keys(coverage, [
      'status',
      'sha256',
      'rows',
      'skippedRows',
      'reloads',
      'supersededRows',
      'firstTurn',
      'lastTurn',
      ...extra,
    ]) &&
    ['recorded', 'unavailable', 'mismatched'].includes(String(coverage.status)) &&
    (coverage.sha256 === null || hash(coverage.sha256)) &&
    ['rows', 'skippedRows', 'reloads', 'supersededRows', ...extra].every(key => integer(coverage[key])) &&
    ['firstTurn', 'lastTurn'].every(key => coverage[key] === null || integer(coverage[key])) &&
    (coverage.status === 'unavailable' ? coverage.sha256 === null && coverage.rows === 0 : coverage.sha256 !== null)
  if (!logCoverage(logs.combat, ['excessRemoved']) || !logCoverage(logs.mayhem) || !logCoverage(logs.deals))
    return invalid()
  const recordedLogs = new Set(
    (['combat', 'mayhem', 'deals'] as const).filter(
      log => (logs[log] as unknown as CivupLogCoverage).status === 'recorded',
    ),
  )
  const transfers = value.goldTransfers
  if (
    recordedLogs.has('deals')
      ? !Array.isArray(transfers) ||
        transfers.length > CIVUP_REPORT_IMPORT_LIMITS.transfers ||
        !transfers.every(
          transfer =>
            object(transfer) &&
            keys(transfer, ['turn', 'from', 'to', 'amount', 'duration']) &&
            ['turn', 'from', 'to', 'amount', 'duration'].every(key => integer(transfer[key])) &&
            transfer.from !== transfer.to &&
            (transfer.from as number) <= 63 &&
            (transfer.to as number) <= 63,
        )
      : transfers !== null
  )
    return invalid()
  if (
    !Array.isArray(value.players) ||
    !Array.isArray(value.teams) ||
    !Array.isArray(value.events) ||
    !Array.isArray(value.captures)
  )
    return invalid()
  if (!Array.isArray(value.contexts)) return invalid()
  if (
    value.players.length > CIVUP_REPORT_IMPORT_LIMITS.players ||
    value.teams.length > CIVUP_REPORT_IMPORT_LIMITS.players ||
    value.captures.length > CIVUP_REPORT_IMPORT_LIMITS.turns ||
    value.events.length > CIVUP_REPORT_IMPORT_LIMITS.events ||
    value.contexts.length > CIVUP_REPORT_IMPORT_LIMITS.turns
  )
    return invalid()
  for (const context of value.contexts) {
    if (
      !object(context) ||
      !keys(context, [
        'sourceIndexes',
        'gameRandomSeed',
        'mapRandomSeed',
        'gameMode',
        'gameSpeed',
        'mapFile',
        'mapSize',
        'mods',
        'bbgVersion',
      ]) ||
      !uniqueIntegers(context.sourceIndexes) ||
      !['gameMode', 'gameSpeed', 'mapFile', 'mapSize', 'bbgVersion'].every(key => nullableString(context[key])) ||
      !Array.isArray(context.mods)
    )
      return invalid()
    for (const seed of [context.gameRandomSeed, context.mapRandomSeed])
      if (seed !== null && (typeof seed !== 'number' || !Number.isSafeInteger(seed))) return invalid()
    for (const mod of context.mods) {
      if (!object(mod) || !keys(mod, ['id', 'title']) || !nullableString(mod.id) || !nullableString(mod.title))
        return invalid()
    }
  }
  const metrics = Object.keys(CIVUP_ANALYSIS_METRICS)
  const metricLog = new Map<string, CivupGameLog>(
    Object.entries(CIVUP_LOG_METRICS).flatMap(([log, list]) => list.map(metric => [metric, log as CivupGameLog])),
  )
  const validValues = (values: unknown) =>
    object(values) &&
    keys(values, metrics) &&
    metrics.every(
      metric =>
        values[metric] === null ||
        (CIVUP_ANALYSIS_METRICS[metric as CivupAnalysisMetric].semantics !== 'unavailable' &&
          typeof values[metric] === 'number' &&
          Number.isFinite(values[metric]) &&
          (!metricLog.has(metric) || (recordedLogs.has(metricLog.get(metric)!) && values[metric] >= 0))),
    )
  const slots = new Set<number>()
  const sources = new Map<number, CivupPostgameReport['captures'][number]>()
  for (const capture of value.captures) {
    if (
      !object(capture) ||
      !keys(capture, ['sourceIndex', 'sha256', 'hashBasis', 'turn', 'turnBasis', 'duplicateOf']) ||
      !integer(capture.sourceIndex) ||
      sources.has(capture.sourceIndex) ||
      (capture.sha256 !== null && !hash(capture.sha256)) ||
      (capture.sha256 === null
        ? capture.hashBasis !== null
        : !['save-bytes', 'snapshot-state'].includes(String(capture.hashBasis))) ||
      (capture.turn !== null && !integer(capture.turn)) ||
      !['save-metadata', 'filename', 'explicit', 'unknown'].includes(String(capture.turnBasis)) ||
      (capture.duplicateOf !== null && !integer(capture.duplicateOf))
    )
      return invalid()
    if (capture.duplicateOf !== null) {
      const original = sources.get(capture.duplicateOf)
      if (
        !original ||
        original.duplicateOf !== null ||
        original.turn !== capture.turn ||
        original.sha256 === null ||
        original.sha256 !== capture.sha256 ||
        original.hashBasis !== capture.hashBasis
      )
        return invalid()
    }
    sources.set(capture.sourceIndex, capture as unknown as CivupPostgameReport['captures'][number])
  }
  for (const player of value.players) {
    if (
      !object(player) ||
      !keys(player, ['slot', 'classification', 'identities', 'turns']) ||
      !integer(player.slot) ||
      slots.has(player.slot) ||
      !['major', 'city-state', 'special', 'unknown'].includes(String(player.classification)) ||
      !Array.isArray(player.identities) ||
      !Array.isArray(player.turns)
    )
      return invalid()
    if (
      player.turns.length > CIVUP_REPORT_IMPORT_LIMITS.turns ||
      player.identities.length > CIVUP_REPORT_IMPORT_LIMITS.turns
    )
      return invalid()
    slots.add(player.slot)
    for (const identity of player.identities) {
      if (
        !object(identity) ||
        !keys(identity, [
          'slot',
          'team',
          'playerName',
          'leader',
          'civilization',
          'isHuman',
          'alive',
          'observedSteamId',
          'verification',
        ]) ||
        identity.slot !== player.slot ||
        (identity.team !== null && !integer(identity.team) && identity.team !== -1) ||
        !['playerName', 'leader', 'civilization', 'observedSteamId'].every(key => nullableString(identity[key])) ||
        !nullableBoolean(identity.isHuman) ||
        !nullableBoolean(identity.alive) ||
        identity.verification !== 'unverified'
      )
        return invalid()
    }
    let previous = -1
    for (const point of player.turns) {
      if (
        !object(point) ||
        !keys(point, ['turn', 'sourceIndex', 'coverage', 'identity', 'values']) ||
        !integer(point.turn) ||
        point.turn <= previous ||
        !turnSet.has(point.turn) ||
        !integer(point.sourceIndex) ||
        !['observed', 'partial', 'missing', 'excluded', 'eliminated'].includes(String(point.coverage)) ||
        !validValues(point.values) ||
        (point.identity !== null && (!integer(point.identity) || point.identity >= player.identities.length))
      )
        return invalid()
      if (
        ['missing', 'excluded', 'eliminated'].includes(String(point.coverage)) &&
        Object.values(point.values as Record<string, unknown>).some(observation => observation !== null)
      )
        return invalid()
      previous = point.turn
    }
  }
  const teamIds = new Set<number>()
  for (const team of value.teams) {
    if (
      !object(team) ||
      !keys(team, ['team', 'turns']) ||
      !integer(team.team) ||
      teamIds.has(team.team) ||
      !Array.isArray(team.turns)
    )
      return invalid()
    teamIds.add(team.team)
    if (team.turns.length > CIVUP_REPORT_IMPORT_LIMITS.turns) return invalid()
    let previous = -1
    for (const point of team.turns) {
      if (
        !object(point) ||
        !keys(point, ['turn', 'slots', 'observedSlots', 'coverage', 'values']) ||
        !integer(point.turn) ||
        point.turn <= previous ||
        !turnSet.has(point.turn) ||
        !uniqueIntegers(point.slots) ||
        !uniqueIntegers(point.observedSlots) ||
        !point.slots.every(slot => slots.has(slot)) ||
        !point.observedSlots.every(slot => (point.slots as number[]).includes(slot)) ||
        !['observed', 'partial', 'missing'].includes(String(point.coverage)) ||
        !validValues(point.values)
      )
        return invalid()
      previous = point.turn
    }
  }
  const eventIds = new Set<string>()
  for (const event of value.events) {
    if (
      !object(event) ||
      !keys(event, [
        'id',
        'type',
        'turn',
        'previousTurn',
        'slot',
        'sourceIndex',
        'evidence',
        'parserType',
        'details',
      ]) ||
      typeof event.id !== 'string' ||
      eventIds.has(event.id) ||
      typeof event.type !== 'string' ||
      !(EVENT_TYPES as readonly string[]).includes(event.type) ||
      !integer(event.turn) ||
      !turnSet.has(event.turn) ||
      event.previousTurn !== event.turn - 1 ||
      !turnSet.has(event.turn - 1) ||
      !integer(event.slot) ||
      !slots.has(event.slot) ||
      !integer(event.sourceIndex) ||
      event.evidence !== 'snapshot-difference' ||
      typeof event.parserType !== 'string' ||
      !object(event.details)
    )
      return invalid()
    eventIds.add(event.id)
    for (const detail of Object.values(event.details)) {
      if (
        detail === null ||
        typeof detail === 'string' ||
        typeof detail === 'boolean' ||
        (typeof detail === 'number' && Number.isFinite(detail))
      )
        continue
      if (
        Array.isArray(detail) &&
        detail.every(
          item =>
            (typeof item === 'number' && Number.isFinite(item)) ||
            (Array.isArray(item) && item.every(number => typeof number === 'number' && Number.isFinite(number))),
        )
      )
        continue
      return invalid()
    }
  }
  if (
    !Array.isArray(value.coverage.gaps) ||
    !Array.isArray(value.coverage.failed) ||
    !uniqueIntegers(value.coverage.unnumberedSourceIndexes) ||
    !uniqueIntegers(value.coverage.excludedSlots) ||
    !integer(value.coverage.duplicateSnapshots)
  )
    return invalid()
  for (const gap of value.coverage.gaps) {
    if (
      !object(gap) ||
      !keys(gap, ['fromTurn', 'toTurn']) ||
      !integer(gap.fromTurn) ||
      !integer(gap.toTurn) ||
      gap.toTurn < gap.fromTurn
    )
      return invalid()
  }
  for (const failure of value.coverage.failed) {
    if (
      !object(failure) ||
      !keys(failure, ['sourceIndex', 'turn', 'stage']) ||
      !integer(failure.sourceIndex) ||
      !sources.has(failure.sourceIndex) ||
      sources.get(failure.sourceIndex)?.turn !== failure.turn ||
      (failure.turn !== null && !integer(failure.turn)) ||
      !['save', 'metadata'].includes(String(failure.stage))
    )
      return invalid()
  }
  if (value.pace !== undefined) {
    const pace = unpackPace(value.pace)
    if (!pace || pace.players.some(player => !slots.has(player.slot))) return invalid()
    value.pace = pace
  }
  const report = value as unknown as CivupPostgameReport
  if (report.spawns !== undefined && !validSpawns(report, keys)) return invalid()
  if (report.military !== undefined && !validMilitary(report, keys)) return invalid()
  if (value.ratings !== undefined) {
    if (!Array.isArray(value.ratings) || value.ratings.length > slots.size) return invalid()
    const seen = new Set<number>()
    for (const row of value.ratings) {
      if (
        !object(row) ||
        !keys(row, ['slot', 'score', 'parts']) ||
        !integer(row.slot) ||
        !slots.has(row.slot) ||
        seen.has(row.slot)
      )
        return invalid()
      seen.add(row.slot)
      if (row.score === null && row.parts === null) continue
      const parts = row.parts
      if (!integer(row.score) || row.score > 100 || !object(parts) || !keys(parts, [...RATING_PARTS])) return invalid()
      let total = 50
      for (const key of RATING_PARTS) {
        const points = parts[key]
        if (typeof points !== 'number' || !Number.isSafeInteger(points) || Math.abs(points) > 100) return invalid()
        total += points
      }
      if (total !== row.score) return invalid()
    }
  }
  if (value.frontContacts !== undefined) {
    if (!Array.isArray(value.frontContacts)) return invalid()
    const teams = new Map<number, Map<number, number>>()
    for (const player of report.players) {
      if (player.classification !== 'major') continue
      const byTurn = new Map<number, number>()
      for (const point of player.turns) {
        const identity = point.identity == null ? null : player.identities[point.identity]
        if (point.coverage === 'eliminated' || identity?.alive === false) break
        if (identity?.team != null && identity.team >= 0) byTurn.set(point.turn - 1, identity.team)
      }
      teams.set(player.slot, byTurn)
    }
    const seen = new Set<string>()
    for (const row of value.frontContacts) {
      if (
        !object(row) ||
        !keys(row, ['turn', 'slot', 'enemy', 'outgoing', 'incoming', 'units']) ||
        !integer(row.turn) ||
        row.turn < 1 ||
        !integer(row.slot) ||
        !integer(row.enemy) ||
        !nullableBoolean(row.outgoing) ||
        !nullableBoolean(row.incoming) ||
        (row.units != null && (!integer(row.units) || row.outgoing !== row.units >= 2))
      )
        return invalid()
      const team = teams.get(row.slot)?.get(row.turn)
      const other = teams.get(row.enemy)?.get(row.turn)
      const key = `${row.turn}:${row.slot}:${row.enemy}`
      if (team == null || other == null || team === other || seen.has(key)) return invalid()
      seen.add(key)
    }
  }
  if (report.starts !== undefined) {
    const majors = new Set(
      report.players.filter(player => player.classification === 'major').map(player => player.slot),
    )
    if (!hasOpeningSave(report) || !validStarts(report.starts, majors, keys)) return invalid()
  }
  const expectedGaps = turns.flatMap((turn, index) =>
    index > 0 && turn > turns[index - 1]! + 1 ? [{ fromTurn: turns[index - 1]! + 1, toTurn: turn - 1 }] : [],
  )
  if (
    report.coverage.gaps.length !== expectedGaps.length ||
    report.coverage.gaps.some(
      (gap, index) => gap.fromTurn !== expectedGaps[index]!.fromTurn || gap.toTurn !== expectedGaps[index]!.toTurn,
    )
  )
    return invalid()
  const failedSaves = new Set(
    report.coverage.failed.filter(failure => failure.stage === 'save').map(failure => failure.sourceIndex),
  )
  const canonicalByTurn = new Map<number, number>()
  for (const capture of report.captures) {
    if (capture.turn == null || capture.duplicateOf != null || failedSaves.has(capture.sourceIndex)) continue
    if (!turnSet.has(capture.turn) || canonicalByTurn.has(capture.turn)) return invalid()
    canonicalByTurn.set(capture.turn, capture.sourceIndex)
  }
  if (
    canonicalByTurn.size !== turnSet.size ||
    report.coverage.duplicateSnapshots !== report.captures.filter(capture => capture.duplicateOf != null).length
  )
    return invalid()
  for (const player of report.players)
    for (const point of player.turns) if (canonicalByTurn.get(point.turn) !== point.sourceIndex) return invalid()
  for (const event of report.events) {
    if (canonicalByTurn.get(event.turn) !== event.sourceIndex || !canonicalByTurn.has(event.previousTurn))
      return invalid()
  }
  for (const context of report.contexts) if (context.sourceIndexes.some(index => !sources.has(index))) return invalid()
  if (report.coverage.unnumberedSourceIndexes.some(index => !sources.has(index) || sources.get(index)?.turn !== null))
    return invalid()
  // Compact reports already rebuilt their teams from these players during expansion.
  if (!compact) {
    const expectedTeams = buildAnalysisTeams(report)
    if (expectedTeams.length !== report.teams.length) return invalid()
    const actualTeams = new Map(
      report.teams.map(team => [team.team, new Map(team.turns.map(point => [point.turn, point]))]),
    )
    for (const team of expectedTeams) {
      const actualTurns = actualTeams.get(team.team)
      if (actualTurns?.size !== team.turns.length) return invalid()
      for (const point of team.turns) {
        const actual = actualTurns.get(point.turn)
        const expectedSlots = new Set(point.slots)
        const expectedObservedSlots = new Set(point.observedSlots)
        if (
          !actual ||
          actual.coverage !== point.coverage ||
          actual.slots.length !== point.slots.length ||
          actual.observedSlots.length !== point.observedSlots.length ||
          actual.slots.some(slot => !expectedSlots.has(slot)) ||
          actual.observedSlots.some(slot => !expectedObservedSlots.has(slot)) ||
          metrics.some(
            metric => actual.values[metric as CivupAnalysisMetric] !== point.values[metric as CivupAnalysisMetric],
          )
        )
          return invalid()
      }
    }
  }
  // Use the reviewed definitions, not labels supplied by an imported file.
  return {
    ...report,
    contexts: report.contexts.map(context => Object.assign({}, context, { gameMode: null })),
    metrics: CIVUP_ANALYSIS_METRICS,
  }
}

export function parseLocalPostgameReport(value: unknown): CivupPostgameReport {
  try {
    return parsePostgameReport(value)
  } catch (error) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw error
    const { ratings, spawns, ...base } = value as Record<string, unknown>
    if (ratings === undefined && spawns === undefined) throw error
    if (ratings !== undefined && spawns !== undefined) {
      for (const field of [{ ratings }, { spawns }]) {
        try {
          return parsePostgameReport({ ...base, ...field })
        } catch {
          continue
        }
      }
    }
    return parsePostgameReport(base)
  }
}

const UNAVAILABLE_LOG: CivupLogCoverage = {
  status: 'unavailable',
  sha256: null,
  rows: 0,
  skippedRows: 0,
  reloads: 0,
  supersededRows: 0,
  firstTurn: null,
  lastTurn: null,
}

/** Reports made before Civ's logs were read lack the log sections and later metrics; both mean unavailable. */
function withLogDefaults(value: unknown, compact: boolean): unknown {
  if (value == null || typeof value !== 'object' || Array.isArray(value)) return value
  const report = value as Record<string, unknown>
  const later = Object.fromEntries(CIVUP_LATER_METRICS.map(metric => [metric, null]))
  const fill = (values: unknown) =>
    values != null && typeof values === 'object' && !Array.isArray(values) ? { ...later, ...values } : values
  const withValues = (points: unknown) =>
    Array.isArray(points)
      ? points.map(point =>
          point != null && typeof point === 'object' && !Array.isArray(point)
            ? { ...point, values: fill((point as Record<string, unknown>).values) }
            : point,
        )
      : points
  const owners = (list: unknown) =>
    Array.isArray(list)
      ? list.map(item =>
          item != null && typeof item === 'object' && !Array.isArray(item)
            ? { ...item, turns: withValues((item as Record<string, unknown>).turns) }
            : item,
        )
      : list
  const legacy = !('logs' in report)
  return {
    ...report,
    ...(legacy && {
      logs: {
        combat: { ...UNAVAILABLE_LOG, excessRemoved: 0 },
        mayhem: { ...UNAVAILABLE_LOG },
        deals: { ...UNAVAILABLE_LOG },
      },
    }),
    ...(!('goldTransfers' in report) && { goldTransfers: null }),
    ...(!compact && { players: owners(report.players), teams: owners(report.teams) }),
  }
}

function withinImportBounds(value: unknown): boolean {
  const encoder = new TextEncoder()
  const buffer = new Uint8Array(3 * CIVUP_REPORT_IMPORT_LIMITS.stringLength)
  let bytes = 0
  let nodes = 0
  function visit(item: unknown, depth: number): boolean {
    if (++nodes > 2_000_000 || depth > 16) return false
    if (typeof item === 'string') {
      if (item.length > CIVUP_REPORT_IMPORT_LIMITS.stringLength) return false
      bytes += encoder.encodeInto(item, buffer).written + 3
    } else if (item != null && typeof item === 'object') {
      const array = Array.isArray(item)
      if (array && item.length > CIVUP_REPORT_IMPORT_LIMITS.events) return false
      const keys = Object.keys(item)
      if (keys.length > CIVUP_REPORT_IMPORT_LIMITS.events) return false
      bytes += keys.length + 2
      for (const key of keys) {
        if (key.length > CIVUP_REPORT_IMPORT_LIMITS.stringLength) return false
        if (!array) bytes += encoder.encodeInto(key, buffer).written + 3
        if (!visit((item as Record<string, unknown>)[key], depth + 1)) return false
      }
    } else {
      bytes += String(item).length + 1
    }
    return bytes <= CIVUP_REPORT_IMPORT_LIMITS.bytes
  }
  return visit(value, 0)
}

export { packPace, selectPace, unpackPace } from './pace/section.ts'
export type { CivupCompactPace, CivupPacePlayer, CivupPaceSection, CivupPaceTurn } from './pace/section.ts'

export function playerRatingLabels(
  report: Pick<CivupPostgameReport, 'players' | 'ratings'>,
  winnerTeam: number | null | undefined,
) {
  const labels = new Map<number, 'MVP' | 'ACE'>()
  if (winnerTeam == null || !report.ratings) return labels
  const majors = report.players.filter(p => p.classification === 'major')
  const sides = Map.groupBy(majors, p => p.identities[0]?.team)
  if (
    sides.size !== 2 ||
    majors.length < 4 ||
    sides.get(winnerTeam)?.length !== majors.length / 2 ||
    sides.has(null) ||
    sides.has(undefined)
  )
    return labels
  const scores = new Map(report.ratings.map(r => [r.slot, r.score]))
  for (const [team, players] of sides) {
    const values = players.map(p => scores.get(p.slot)).filter(x => x != null)
    const top = Math.max(...values)
    if (values.every(x => x === top) || (team !== winnerTeam && top < 50)) continue
    for (const p of players) if (scores.get(p.slot) === top) labels.set(p.slot, team === winnerTeam ? 'MVP' : 'ACE')
  }
  return labels
}
