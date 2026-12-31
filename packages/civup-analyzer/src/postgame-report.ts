import type { CivReplayPlayerSnapshot, CivReplayProgressionSnapshot } from './civreplay/players.ts'
import type { CivReplaySnapshotTimeline, CivReplayTurnSnapshot } from './civreplay/snapshot.ts'
import type { CivupCombatLog } from './combat-log.ts'
import type { CivupDealsLog } from './deals-log.ts'
import type { CivupMayhemLog } from './mayhem-log.ts'
import type {
  CivupAnalysisEvent,
  CivupAnalysisPlayer,
  CivupAnalysisSource,
  CivupAnalysisValues,
  CivupCombatCoverage,
  CivupGameLog,
  CivupLogCoverage,
  CivupPostgameReport,
} from './postgame-types.ts'
import { createHash } from 'node:crypto'
import { inflateRawSync } from 'node:zlib'
import { MAX_CIV6_SAVE_UNCOMPRESSED_BYTES, parseZipEntries, readZipEntryData } from '@civup/civ6-save-metadata'
import { attachCivReplaySnapshotEvents } from './civreplay/events.ts'
import { analyzeCivReplaySnapshotsBytes } from './civreplay/snapshot.ts'
import { militaryStrengths } from './civreplay/strength.ts'
import { combatDamage, parseCombatLog } from './combat-log.ts'
import { goldPerTurnAt, parseDealsLog } from './deals-log.ts'
import { frontContacts } from './front-contact.ts'
import { civHash } from './hash.ts'
import { MAYHEM_TOTAL_KEYS, mayhemTotals, parseMayhemLog } from './mayhem-log.ts'
import { Military } from './military.ts'
import { buildAnalysisTeams, emptyAnalysisValues as emptyValues } from './postgame-teams.ts'
import { CIVUP_ANALYSIS_METRICS } from './postgame-types.ts'
import { iterateSaveFilesFromSourceBytes } from './save-source.ts'
import { startFacts } from './start-facts.ts'
import { hasOpeningSave } from './start-types.ts'
import { MAX_CIV_LOG_BYTES, playerStatsRestartTurns } from './turn-log.ts'

/** Civ log files the analyzer reads, by file name. */
export const CIVUP_ANALYZED_LOGS = [
  'CombatLog.csv',
  'AI_MayhemTracker.csv',
  'DiplomacyDeals.log',
  'Player_Stats.csv',
  'City_BuildQueue.csv',
] as const
export type CivupAnalyzedLog = (typeof CIVUP_ANALYZED_LOGS)[number]
/** Each file's contents in the order the versions were written. */
export type CivupGameLogTexts = Partial<Record<CivupAnalyzedLog, string[]>>

export interface CivupPostgameOptions {
  /** Private postgame extraction. Readers enforce when starts can be disclosed. */
  includeStarts?: boolean
  captureNames?: ReadonlySet<string>
  onSnapshot?: (snapshot: CivReplayTurnSnapshot, previous: CivReplayTurnSnapshot | null, turn: number) => void
  attemptId: string
  /** A single otherwise unnumbered save can be placed explicitly; never applied to a ZIP. */
  turn?: number | null
  /**
   * Civ's own logs. When omitted, a ZIP's log entries are used, matched by file name; pass null to
   * ignore them.
   */
  gameLogs?: CivupGameLogTexts | null
}

export interface CivupPostgameTimelineOptions extends CivupPostgameOptions {
  source: CivupAnalysisSource
}

/** Local extraction only. Does not accept results, verify accounts, or publish artifacts. */
export function analyzePostgameReportBytes(
  source: string,
  bytes: Uint8Array,
  options: CivupPostgameOptions,
): CivupPostgameReport {
  const kind = /\.json$/i.test(source) ? 'snapshot-timeline' : /\.Civ6Save$/i.test(source) ? 'save' : 'autosave-zip'
  const provenance: CivupAnalysisSource = {
    kind,
    sha256: sha256(bytes),
    byteLength: bytes.byteLength,
    parserVersion: 'civreplay-save-v1',
    inputSchemaVersion: kind === 'snapshot-timeline' ? 1 : null,
  }
  if (kind === 'snapshot-timeline') {
    const timeline: unknown = JSON.parse(new TextDecoder().decode(bytes))
    assertSnapshotTimeline(timeline)
    return projectPostgameTimeline(timeline, { ...options, source: provenance })
  }
  if (kind !== 'save' && options.turn != null) throw new Error('Choose one save when supplying an explicit turn.')
  const gameLogs = options.gameLogs === undefined && kind === 'autosave-zip' ? zipGameLogs(bytes) : options.gameLogs
  const projection = new PostgameProjection(provenance, { ...options, gameLogs })
  let cached: { hash: string; snapshot: CivReplayTurnSnapshot } | null = null
  // The archive bytes stay resident, but only the current and previous rich snapshots survive.
  for (const file of iterateSaveFilesFromSourceBytes(source, bytes, { captureNames: options.captureNames })) {
    const hash = sha256(file.bytes)
    if (cached !== null && cached.hash === hash) {
      if (cached.snapshot.gameTurn == null && cached.snapshot.turnFromName !== file.turnFromName)
        throw new Error('Identical saves have different turn labels. Choose one game attempt before analyzing it.')
      projection.add({ ...cached.snapshot, index: file.index, turnFromName: file.turnFromName }, hash)
      continue
    }
    const timeline = analyzeCivReplaySnapshotsBytes('capture.Civ6Save', file.bytes)
    const snapshot = timeline.snapshots[0]
    if (!snapshot) {
      projection.fail(file.index, file.turnFromName, hash, file.gameTurn != null)
      continue
    }
    snapshot.index = file.index
    snapshot.turnFromName = file.turnFromName
    projection.add(snapshot, hash)
    cached = { hash, snapshot }
  }
  return projection.finish()
}

export function projectPostgameTimeline(
  timeline: CivReplaySnapshotTimeline,
  options: CivupPostgameTimelineOptions,
): CivupPostgameReport {
  const projection = new PostgameProjection(options.source, options)
  for (const snapshot of timeline.snapshots) {
    const hash = sha256(
      JSON.stringify({
        gameTurn: snapshot.gameTurn ?? null,
        observedPlayers: snapshot.observedPlayers ?? [],
        gameRandomSeed: snapshot.gameRandomSeed,
        mapRandomSeed: snapshot.mapRandomSeed,
        observedSettings: snapshot.observedSettings ?? null,
        map: snapshot.map,
        players: snapshot.players,
      }),
    )
    projection.add(snapshot, hash)
  }
  for (const failure of timeline.failures) projection.fail(failure.index, failure.turnFromName, null)
  return projection.finish()
}

class PostgameProjection {
  private report: CivupPostgameReport
  private previous: CivReplayTurnSnapshot | null = null
  private seen = new Map<number, { hash: string; sourceIndex: number }>()
  private players = new Map<number, CivupAnalysisPlayer>()
  private seeds: [number | null, number | null] = [null, null]
  private eliminated = new Set<number>()
  private eliminatedOnce = new Set<number>()
  private sourceIndexes = new Set<number>()
  private seenCityLocations = new Set<string>()
  private seenDistrictOwners = new Map<string, number>()
  private military?: Military
  private combatLog: CivupCombatLog | null = null
  private mayhemLog: CivupMayhemLog | null = null
  private dealsLog: CivupDealsLog | null = null
  private logHashes: Partial<Record<CivupGameLog, string>> = {}
  /** turn -> "player:index" of units the combat log names, to read their health from that turn's save */
  private combatUnits = new Map<number, Set<string>>()
  private unitStates = new Map<string, { type: number; damage: number }>()
  /** Turns around each logged unit death, and the units each player had then. */
  private deathTurns = new Set<number>()
  private unitsByTurn = new Map<number, Map<number, Map<number, number>>>()

  constructor(
    source: CivupAnalysisSource,
    private options: CivupPostgameOptions,
  ) {
    if (!options.attemptId.trim()) throw new Error('Give this game attempt an ID.')
    if (options.turn != null && (!Number.isSafeInteger(options.turn) || options.turn < 0))
      throw new Error('Choose a whole-number turn of zero or later.')
    this.report = {
      tool: 'civup-analyzer',
      kind: 'postgame-analysis',
      schemaVersion: 1,
      analysisVersion: 1,
      generatedAt: new Date().toISOString(),
      attempt: { id: options.attemptId, authority: 'local-unverified' },
      source,
      contexts: [],
      metrics: CIVUP_ANALYSIS_METRICS,
      coverage: {
        state: 'unavailable',
        wholeMatch: 'unknown',
        turns: [],
        gaps: [],
        failed: [],
        unnumberedSourceIndexes: [],
        duplicateSnapshots: 0,
        excludedSlots: [],
      },
      captures: [],
      players: [],
      teams: [],
      events: [],
      logs: { combat: { ...unavailableLog(), excessRemoved: 0 }, mayhem: unavailableLog(), deals: unavailableLog() },
      goldTransfers: null,
      performance: { status: 'unavailable', reason: 'not-calibrated' },
    }
    const logs = options.gameLogs ?? {}
    const texts = (name: CivupAnalyzedLog) => logs[name]?.filter(text => text.trim()) ?? []
    const restartTurns = playerStatsRestartTurns(texts('Player_Stats.csv'))
    const read = <T>(log: CivupGameLog, name: CivupAnalyzedLog, parse: (texts: string[]) => T): T | null => {
      const contents = texts(name)
      if (!contents.length) return null
      try {
        const parsed = parse(contents)
        this.logHashes[log] = sha256(contents.join('\n'))
        return parsed
      } catch {
        return null
      }
    }
    this.combatLog = read('combat', 'CombatLog.csv', contents => parseCombatLog(contents, { restartTurns }))
    this.mayhemLog = read('mayhem', 'AI_MayhemTracker.csv', contents => parseMayhemLog(contents, { restartTurns }))
    this.dealsLog = read('deals', 'DiplomacyDeals.log', contents => parseDealsLog(contents, { restartTurns }))
    const queue = texts('City_BuildQueue.csv')
    if (queue.length || this.combatLog || this.mayhemLog)
      this.military = new Military(queue, restartTurns, this.mayhemLog, this.combatLog?.rows ?? [])
    for (const event of this.mayhemLog?.events ?? [])
      if (event.type === 'Death') this.deathTurns.add(event.turn).add(event.turn + 1)
    if (this.combatLog) {
      for (const row of this.combatLog.rows) {
        for (const side of [row.attacker, row.defender]) {
          if (side.objectType !== 1) continue
          let units = this.combatUnits.get(row.turn)
          if (!units) this.combatUnits.set(row.turn, (units = new Set()))
          units.add(`${side.player}:${side.id & 0xffff}`)
        }
      }
    }
  }

  fail(sourceIndex: number, turn: number | null, hash: string | null, fromHeader = false) {
    this.registerSource(sourceIndex)
    this.report.coverage.failed.push({ sourceIndex, turn, stage: 'save' })
    this.report.captures.push({
      sourceIndex,
      sha256: hash,
      hashBasis: hash == null ? null : 'save-bytes',
      turn,
      turnBasis: fromHeader ? 'save-metadata' : turn == null ? 'unknown' : 'filename',
      duplicateOf: null,
    })
  }

  add(snapshot: CivReplayTurnSnapshot, hash: string) {
    this.registerSource(snapshot.index)
    const turn = snapshot.gameTurn ?? snapshot.turnFromName ?? this.options.turn ?? null
    if (turn != null && (!Number.isSafeInteger(turn) || turn < 0))
      throw new Error('The recording contains an invalid turn.')
    const turnBasis =
      snapshot.gameTurn != null
        ? 'save-metadata'
        : snapshot.turnFromName != null
          ? 'filename'
          : turn != null
            ? 'explicit'
            : 'unknown'
    const capture: CivupPostgameReport['captures'][number] = {
      sourceIndex: snapshot.index,
      sha256: hash,
      hashBasis: this.report.source.kind === 'snapshot-timeline' ? 'snapshot-state' : 'save-bytes',
      turn,
      turnBasis,
      duplicateOf: null,
    }
    this.report.captures.push(capture)
    if (turn == null) {
      this.observePlayers(snapshot, false)
      this.rememberLocations(snapshot)
      this.report.coverage.unnumberedSourceIndexes.push(snapshot.index)
      this.previous = null
      return
    }
    if (this.options.turn != null && turn !== this.options.turn)
      throw new Error('The save contains a different turn from the one supplied.')
    const prior = this.seen.get(turn)
    if (prior) {
      if (prior.hash !== hash)
        throw new Error(`Turn ${turn} has different recordings. Select one game attempt before analyzing it.`)
      capture.duplicateOf = prior.sourceIndex
      this.report.coverage.duplicateSnapshots++
      return
    }
    const lastTurn = this.report.coverage.turns.at(-1)
    if (lastTurn != null && turn < lastTurn)
      throw new Error('The recording goes back to an earlier turn. Select one game attempt before analyzing it.')
    for (const [index, seed] of [snapshot.gameRandomSeed, snapshot.mapRandomSeed].entries()) {
      if (seed == null) continue
      if (this.seeds[index] != null && this.seeds[index] !== seed)
        throw new Error('The recording contains different game setups. Analyze each game attempt separately.')
      this.seeds[index] = seed
    }
    this.seen.set(turn, { hash, sourceIndex: snapshot.index })
    if (
      this.options.includeStarts === true &&
      this.report.captures.length === 1 &&
      (snapshot.gameTurn === 1 || snapshot.gameTurn === 2)
    ) {
      const starts = startFacts(snapshot)
      if (starts?.length) this.report.starts = starts
    }
    this.rememberCombatUnits(snapshot, turn)
    const observations = this.observePlayers(snapshot)
    for (const slot of this.eliminated) this.eliminatedOnce.add(slot)
    if (turn > 1 && snapshot.map.tiles[0]?.owner !== undefined) {
      const teams = new Map<number, number>()
      for (const { slot, team } of snapshot.observedPlayers ?? [])
        if (team != null && team >= 0 && !this.eliminatedOnce.has(slot)) teams.set(slot, team)
      for (const row of frontContacts(turn - 1, snapshot, teams))
        if (row.outgoing || row.incoming) (this.report.frontContacts ??= []).push(row)
    }
    const strengths = militaryStrengths(snapshot.players.players)
    const settings = snapshot.observedSettings
    const context = {
      gameRandomSeed: snapshot.gameRandomSeed,
      mapRandomSeed: snapshot.mapRandomSeed,
      // Legacy metadata/timelines infer this from headcount, not the observed teams.
      gameMode: null,
      gameSpeed: settings?.gameSpeed ?? null,
      mapFile: settings?.mapFile ?? null,
      mapSize: settings?.mapSize ?? null,
      mods: (settings?.mods ?? []).map(mod => ({ id: mod.id, title: mod.title })),
      bbgVersion: settings?.bbgVersion ?? null,
    }
    const knownContext = this.report.contexts.find(
      previous =>
        JSON.stringify({ ...previous, sourceIndexes: [] }) === JSON.stringify({ sourceIndexes: [], ...context }),
    )
    if (knownContext) knownContext.sourceIndexes.push(snapshot.index)
    else this.report.contexts.push({ sourceIndexes: [snapshot.index], ...context })
    this.report.coverage.turns.push(turn)
    if (lastTurn != null && turn > lastTurn + 1)
      this.report.coverage.gaps.push({ fromTurn: lastTurn + 1, toTurn: turn - 1 })
    for (const [slot, player] of this.players) {
      const observation = observations.get(slot)
      const parsed = observation?.parsed
      const excluded = player.classification === 'city-state' || player.classification === 'special'
      const eliminated = this.eliminated.has(slot)
      const values = !parsed || excluded || eliminated ? emptyValues() : playerValues(parsed, strengths.get(slot))
      player.turns.push({
        turn,
        sourceIndex: snapshot.index,
        identity: observation?.identityIndex ?? null,
        coverage: excluded
          ? 'excluded'
          : eliminated
            ? 'eliminated'
            : !parsed
              ? 'missing'
              : snapshot.players.parsedPlayerCount < snapshot.players.internalPlayerCount
                ? 'partial'
                : 'observed',
        values,
      })
    }
    // Never trust imported event lists: regenerate only after accepted duplicate/branch checks.
    const numbered: CivReplayTurnSnapshot = { ...snapshot, turnFromName: turn, events: [] }
    if (this.previous && this.previous.turnFromName === turn - 1) {
      attachCivReplaySnapshotEvents([this.previous, numbered])
      for (const event of numbered.events) {
        if (this.players.get(event.playerId)?.turns.at(-1)?.coverage === 'excluded') continue
        const { type, turn: _turn, playerId, ...details } = event
        if (type === 'cityFounded' && this.seenCityLocations.has(`${event.x}:${event.y}`)) continue
        if (type === 'districtPlaced') {
          const key = `${event.globalId}:${event.x}:${event.y}:${event.districtType}`
          const previousOwner = this.seenDistrictOwners.get(key)
          if (previousOwner == null) {
            this.event('districtFirstObserved', type, turn, playerId, snapshot.index, details)
          } else if (
            previousOwner !== playerId &&
            this.previous.players.players.some(
              player =>
                player.id === previousOwner &&
                player.districts.some(
                  district => `${district.globalId}:${district.x}:${district.y}:${district.type}` === key,
                ),
            )
          ) {
            this.event('districtOwnerChanged', type, turn, playerId, snapshot.index, {
              ...details,
              previousOwner,
              currentOwner: playerId,
            })
          }
          continue
        }
        // Creation method/city attribution is heuristic and is deliberately not promoted.
        if (type === 'unitCreated') {
          const unit = event as Extract<typeof event, { type: 'unitCreated' }>
          this.event('unitFirstObserved', type, turn, playerId, snapshot.index, {
            unitId: unit.unitId,
            unitType: unit.unitType,
            x: unit.x,
            y: unit.y,
            name: unit.name,
          })
        } else {
          const outputType =
            type === 'cityFounded'
              ? 'cityFirstObserved'
              : type === 'unitLost'
                ? 'unitNoLongerObserved'
                : type === 'unitUpgraded'
                  ? 'unitTypeChanged'
                  : type
          this.event(outputType, type, turn, playerId, snapshot.index, details)
        }
      }
      this.ownershipEvents(this.previous, numbered, turn)
    }
    this.rememberLocations(snapshot)
    this.options.onSnapshot?.(numbered, this.previous, turn)
    this.military?.add(numbered, this.previous, turn)
    this.previous = numbered
  }

  private rememberCombatUnits(snapshot: CivReplayTurnSnapshot, turn: number) {
    if (this.deathTurns.has(turn))
      this.unitsByTurn.set(
        turn,
        new Map(
          snapshot.players.players.map(player => [player.id, new Map(player.units.map(unit => [unit.id, unit.type]))]),
        ),
      )
    const wanted = this.combatUnits.get(turn)
    if (!wanted) return
    for (const player of snapshot.players.players)
      for (const unit of player.units) {
        const key = `${player.id}:${unit.id}`
        if (wanted.has(key)) this.unitStates.set(`${turn}:${key}`, { type: unit.type, damage: unit.damage })
      }
  }

  /** Damage values are running totals through the end of each recorded turn, for major players only. */
  private applyCombat() {
    const log = this.combatLog
    if (!log) return
    const turns = new Set(this.report.coverage.turns)
    const coverage: CivupCombatCoverage = {
      ...recordedLog(this.logHashes.combat!, log, log.rows),
      excessRemoved: 0,
    }
    // A log left over from another game names units that these saves don't have.
    let checked = 0
    let matched = 0
    for (const row of log.rows) {
      if (!turns.has(row.turn)) continue
      const sides = row.attacker.objectType === 1 ? [row.attacker] : []
      if (row.defender.objectType === 1 && row.attacker.objectType === 1) sides.push(row.defender)
      for (const side of sides) {
        checked++
        const state = this.unitStates.get(`${row.turn}:${side.player}:${side.id & 0xffff}`)
        if (state && state.type === civHash(side.type)) matched++
      }
    }
    if (checked >= 10 && matched / checked < 0.6) {
      this.report.logs.combat = { ...coverage, status: 'mismatched' }
      return
    }
    const damage = combatDamage(log, {
      majorSlots: this.majorSlots(),
      onCombat: (row, dealt, taken) => {
        const type = this.unitStates.get(`${row.turn}:${row.defender.player}:${row.defender.id & 0xffff}`)?.type
        this.military?.combat(row, dealt, taken, type)
      },
      unitDamageAtTurnStart: (turn, player, index, type) => {
        const state = this.unitStates.get(`${turn}:${player}:${index}`)
        return state && (type == null || state.type === civHash(type)) ? state.damage : null
      },
    })
    this.report.logs.combat = { ...coverage, excessRemoved: damage.excessRemoved }
    const combatTurns = [...damage.byTurn.keys()].sort((a, b) => a - b)
    for (const player of this.majorPlayers()) {
      const total = {
        dealt: 0,
        taken: 0,
        dealtUnits: 0,
        dealtCities: 0,
        takenUnits: 0,
        takenCities: 0,
        dealtOther: 0,
        takenOther: 0,
      }
      let next = 0
      for (const point of player.turns) {
        while (next < combatTurns.length && combatTurns[next]! <= point.turn) {
          const value = damage.byTurn.get(combatTurns[next]!)!.get(player.slot)
          next++
          if (!value) continue
          total.dealtUnits += value.dealt.major.units
          total.dealtCities += value.dealt.major.cities
          total.takenUnits += value.taken.major.units
          total.takenCities += value.taken.major.cities
          total.dealtOther += value.dealt.other.units + value.dealt.other.cities
          total.takenOther += value.taken.other.units + value.taken.other.cities
        }
        if (point.coverage !== 'observed' && point.coverage !== 'partial') continue
        point.values.damageDealtUnits = total.dealtUnits
        point.values.damageDealtCities = total.dealtCities
        point.values.damageDealt = total.dealtUnits + total.dealtCities
        point.values.damageTakenUnits = total.takenUnits
        point.values.damageTakenCities = total.takenCities
        point.values.damageTaken = total.takenUnits + total.takenCities
        point.values.damageDealtOther = total.dealtOther
        point.values.damageTakenOther = total.takenOther
      }
    }
  }

  /** Kills, captures and pillaging as running totals through the end of each recorded turn. */
  private applyMayhem() {
    const log = this.mayhemLog
    if (!log) return
    const coverage = recordedLog(this.logHashes.mayhem!, log, log.events)
    // A log left over from another game names deaths these saves don't show.
    let checked = 0
    let matched = 0
    for (const event of log.events) {
      if (event.type !== 'Death' || event.defender == null || !event.defenderType) continue
      const before = this.unitsByTurn.get(event.turn)?.get(event.defender)
      const after = this.unitsByTurn.get(event.turn + 1)?.get(event.defender)
      if (!before || !after) continue
      checked++
      const type = civHash(event.defenderType)
      if ([...before].some(([id, unitType]) => unitType === type && !after.has(id))) matched++
    }
    if (checked >= 10 && matched / checked < 0.6) {
      this.report.logs.mayhem = { ...coverage, status: 'mismatched' }
      return
    }
    this.report.logs.mayhem = coverage
    const byTurn = mayhemTotals(log, this.majorSlots())
    const eventTurns = [...byTurn.keys()].sort((a, b) => a - b)
    for (const player of this.majorPlayers()) {
      const total = Object.fromEntries(MAYHEM_TOTAL_KEYS.map(key => [key, 0])) as Record<
        (typeof MAYHEM_TOTAL_KEYS)[number],
        number
      >
      let next = 0
      for (const point of player.turns) {
        while (next < eventTurns.length && eventTurns[next]! <= point.turn) {
          const value = byTurn.get(eventTurns[next]!)!.get(player.slot)
          next++
          if (value) for (const key of MAYHEM_TOTAL_KEYS) total[key] += value[key]
        }
        if (point.coverage !== 'observed' && point.coverage !== 'partial') continue
        for (const key of MAYHEM_TOTAL_KEYS) point.values[key] = total[key]
      }
    }
  }

  /** One-time gold as running totals, and gold per turn as the rate at the end of each recorded turn. */
  private applyDeals() {
    const log = this.dealsLog
    if (!log) return
    const majors = this.majorSlots()
    const transfers = log.transfers.filter(transfer => majors.has(transfer.from) && majors.has(transfer.to))
    this.report.logs.deals = recordedLog(this.logHashes.deals!, log, transfers)
    this.report.goldTransfers = transfers
    for (const player of this.majorPlayers()) {
      let given = 0
      let received = 0
      let next = 0
      const lumps = transfers.filter(transfer => transfer.duration === 0)
      for (const point of player.turns) {
        while (next < lumps.length && lumps[next]!.turn <= point.turn) {
          const transfer = lumps[next]!
          next++
          if (transfer.from === player.slot) given += transfer.amount
          if (transfer.to === player.slot) received += transfer.amount
        }
        if (point.coverage !== 'observed' && point.coverage !== 'partial') continue
        const rate = goldPerTurnAt(transfers, player.slot, point.turn)
        point.values.goldGiven = given
        point.values.goldReceived = received
        point.values.goldPerTurnGiven = rate.given
        point.values.goldPerTurnReceived = rate.received
      }
    }
  }

  private majorPlayers() {
    return this.report.players.filter(player => player.classification === 'major')
  }

  private majorSlots() {
    return new Set(this.majorPlayers().map(player => player.slot))
  }

  private rememberLocations(snapshot: CivReplayTurnSnapshot) {
    for (const player of snapshot.players.players) {
      for (const city of player.cities) this.seenCityLocations.add(`${city.x}:${city.y}`)
      for (const district of player.districts)
        this.seenDistrictOwners.set(`${district.globalId}:${district.x}:${district.y}:${district.type}`, player.id)
    }
  }

  private registerSource(index: number) {
    if (!Number.isSafeInteger(index) || index < 0 || this.sourceIndexes.has(index))
      throw new Error('Each recording must have a different source index.')
    this.sourceIndexes.add(index)
  }

  private observePlayers(snapshot: CivReplayTurnSnapshot, trackAlive = true) {
    const identities = (snapshot.observedPlayers ?? []).map(player => ({
      slot: player.slot,
      team: player.team,
      playerName: player.playerName,
      leader: player.leader,
      civilization: player.civilization,
      isHuman: player.isHuman,
      alive: player.alive,
      observedSteamId: player.observedSteamId ?? null,
      verification: 'unverified' as const,
    }))
    const slots = new Set([
      ...identities.map(player => player.slot),
      ...snapshot.players.players.map(player => player.id),
    ])
    const minorSlots = new Set(
      snapshot.cityStates.cityStates.flatMap(city => (city.playerId == null ? [] : [city.playerId])),
    )
    const observations = new Map<
      number,
      { parsed: CivReplayPlayerSnapshot | undefined; identityIndex: number | null }
    >()
    for (const slot of slots) {
      const identity = identities.find(player => player.slot === slot)
      const parsed = snapshot.players.players.find(player => player.id === slot)
      const classification = identity
        ? 'major'
        : slot >= 62
          ? 'special'
          : minorSlots.has(slot)
            ? 'city-state'
            : 'unknown'
      const player: CivupAnalysisPlayer = this.players.get(slot) ?? { slot, classification, identities: [], turns: [] }
      if (classification !== 'unknown') player.classification = classification
      let identityIndex: number | null = null
      if (identity) {
        identityIndex = player.identities.findIndex(previous => JSON.stringify(previous) === JSON.stringify(identity))
        if (identityIndex === -1) {
          identityIndex = player.identities.length
          player.identities.push(identity)
        }
        if (trackAlive && identity.alive === false) this.eliminated.add(slot)
        else if (trackAlive && identity.alive === true) this.eliminated.delete(slot)
      }
      this.players.set(slot, player)
      observations.set(slot, { parsed, identityIndex })
    }
    return observations
  }

  private event(
    type: CivupAnalysisEvent['type'],
    parserType: string,
    turn: number,
    slot: number,
    sourceIndex: number,
    details: CivupAnalysisEvent['details'],
  ) {
    this.report.events.push({
      id: `${sourceIndex}:${this.report.events.length}`,
      type,
      turn,
      previousTurn: turn - 1,
      slot,
      sourceIndex,
      evidence: 'snapshot-difference',
      parserType,
      details,
    })
  }

  private ownershipEvents(previous: CivReplayTurnSnapshot, current: CivReplayTurnSnapshot, turn: number) {
    const owners = new Map(
      previous.players.players.flatMap(player =>
        player.cities.map(city => [`${city.x}:${city.y}`, player.id] as const),
      ),
    )
    for (const player of current.players.players) {
      for (const city of player.cities) {
        const owner = owners.get(`${city.x}:${city.y}`)
        if (owner == null || owner === player.id || this.players.get(player.id)?.turns.at(-1)?.coverage === 'excluded')
          continue
        this.event('cityOwnerChanged', 'cityOwnerChanged', turn, player.id, current.index, {
          cityId: city.id,
          name: city.name,
          x: city.x,
          y: city.y,
          previousOwner: owner,
          currentOwner: player.id,
        })
      }
    }
  }

  finish(): CivupPostgameReport {
    if (this.report.starts && !hasOpeningSave(this.report)) delete this.report.starts
    this.report.players = [...this.players.values()].sort((a, b) => a.slot - b.slot)
    this.report.coverage.excludedSlots = this.report.players
      .filter(player => player.classification === 'special' || player.classification === 'city-state')
      .map(player => player.slot)
    this.military?.prepare(this.report)
    this.applyCombat()
    this.applyMayhem()
    this.military?.finish(this.report, this.mayhemLog)
    this.applyDeals()
    this.report.coverage.state = this.report.players.some(player =>
      player.turns.some(turn => Object.values(turn.values).some(value => value != null)),
    )
      ? 'partial'
      : 'unavailable'
    this.report.teams = buildAnalysisTeams(this.report)
    return this.report
  }
}

function unavailableLog(): CivupLogCoverage {
  return {
    status: 'unavailable',
    sha256: null,
    rows: 0,
    skippedRows: 0,
    reloads: 0,
    supersededRows: 0,
    firstTurn: null,
    lastTurn: null,
  }
}

function recordedLog(
  sha256: string,
  log: { skippedRows: number; reloads: number; supersededRows: number },
  rows: readonly { turn: number }[],
): CivupLogCoverage {
  return {
    status: 'recorded',
    sha256,
    rows: rows.length,
    skippedRows: log.skippedRows,
    reloads: log.reloads,
    supersededRows: log.supersededRows,
    firstTurn: rows[0]?.turn ?? null,
    lastTurn: rows.at(-1)?.turn ?? null,
  }
}

/** Log entries matched by file name, each file's versions in the order they were written to the archive. */
export function zipGameLogs(bytes: Uint8Array): CivupGameLogTexts {
  const logs: CivupGameLogTexts = {}
  const entries = parseZipEntries(bytes)
    .filter(entry => !entry.directory)
    .sort((a, b) => a.localHeaderOffset - b.localHeaderOffset)
  for (const name of CIVUP_ANALYZED_LOGS) {
    const matching = entries.filter(entry => entry.name.split('/').at(-1)?.toLowerCase() === name.toLowerCase())
    const total = matching.reduce((sum, entry) => sum + entry.uncompressedSize, 0)
    // An oversized or unreadable log leaves its values unavailable rather than failing the analysis.
    if (
      !matching.length ||
      total > MAX_CIV_LOG_BYTES ||
      matching.some(entry => entry.compressedSize > MAX_CIV_LOG_BYTES)
    )
      continue
    try {
      logs[name] = matching.map(entry => {
        const data = readZipEntryData(
          bytes,
          entry,
          (compressed, { maxOutputLength }) =>
            new Uint8Array(
              inflateRawSync(compressed, {
                maxOutputLength: Math.min(maxOutputLength, MAX_CIV_LOG_BYTES, MAX_CIV6_SAVE_UNCOMPRESSED_BYTES),
              }),
            ),
        )
        if (data.byteLength !== entry.uncompressedSize)
          throw new Error('A log in the archive does not match its recorded size.')
        return new TextDecoder('latin1').decode(data)
      })
    } catch {
      delete logs[name]
    }
  }
  return logs
}

export function playerValues(
  player: CivReplayPlayerSnapshot,
  strength: number | null | undefined,
): CivupAnalysisValues {
  const values = emptyValues()
  const cityListComplete = player.cityCount === player.cities.length
  if (cityListComplete) {
    values.cities = player.cityCount
    values.population = sumFinite(player.cities.map(city => city.population))
    for (const [metric, type] of Object.entries({
      science: 'SCIENCE',
      culture: 'CULTURE',
      production: 'PRODUCTION',
      food: 'FOOD',
      goldIncome: 'GOLD',
      faithIncome: 'FAITH',
    })) {
      const hash = civHash(`YIELD_${type}`)
      // An omitted yield key is unknown, including when other city yields are decoded.
      values[metric as keyof CivupAnalysisValues] =
        player.cities.length === 0
          ? null
          : sumFinite(player.cities.map(city => city.yields.find(item => item.hash === hash)?.value ?? null))
    }
  }
  values.treasury = finite(player.gold)
  values.faithBalance = finite(player.faith)
  values.maintenance = finite(player.maintenance)
  values.units = player.units.length
  values.militaryStrength = strength ?? null
  values.districts = player.districtCount === player.districts.length ? player.districts.length : null
  values.districtsBuilt =
    values.districts == null ? null : player.districts.filter(district => district.built !== 0).length
  values.improvements = player.improvements.length
  values.tradeRoutes = player.tradeRouteCount === player.tradeRoutes.length ? player.tradeRouteCount : null
  values.technologies = countProgression(player.techs, 'found')
  values.civics = countProgression(player.civics, 'found')
  values.technologiesBoosted = countProgression(player.techs, 'boost')
  values.civicsBoosted = countProgression(player.civics, 'boost')
  return values
}

function countProgression(progression: CivReplayProgressionSnapshot | null, key: 'found' | 'boost'): number | null {
  return progression == null ? null : progression[key].filter(item => item.value).length
}

function finite(value: number | null): number | null {
  return value != null && Number.isFinite(value) ? value : null
}
function sumFinite(values: (number | null)[]): number | null {
  return values.some(value => finite(value) == null) ? null : values.reduce<number>((sum, value) => sum + value!, 0)
}
function sha256(bytes: Uint8Array | string): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function assertSnapshotTimeline(value: unknown): asserts value is CivReplaySnapshotTimeline {
  const timeline = value as Partial<CivReplaySnapshotTimeline> | null
  if (
    !timeline ||
    timeline.tool !== 'civup-analyzer' ||
    timeline.schemaVersion !== 1 ||
    !Array.isArray(timeline.snapshots) ||
    !Array.isArray(timeline.failures)
  )
    throw new Error('Choose a CivUp snapshot timeline JSON file.')
  for (const snapshot of timeline.snapshots) {
    if (
      !snapshot ||
      !Number.isSafeInteger(snapshot.index) ||
      !snapshot.map ||
      !snapshot.players ||
      !Array.isArray(snapshot.players.players) ||
      !snapshot.cityStates ||
      !Array.isArray(snapshot.cityStates.cityStates)
    )
      throw new Error('The snapshot timeline is missing game data. Export it again with the snapshot command.')
  }
}
