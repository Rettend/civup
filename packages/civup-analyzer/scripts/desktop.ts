import type { ScoreWeights } from '../src/performance-score.ts'
import type { CivupCompactPostgameReport } from '../src/postgame.ts'
import { inflateRawSync } from 'node:zlib'
import {
  parseCiv6SaveMetadata,
  listAutosaveZipEntries,
  parseZipEntries,
  readZipEntryData,
} from '@civup/civ6-save-metadata'
import { gameDataFiles, scoreWeightsFile } from '../../../config/game-data.ts'
import { localStartsAllowed } from '../src/local-saves.ts'
import { analyzeLocalRecording, analyzeRankedReport } from '../src/pace/report.ts'
import { GAME_DETAIL_LOGS, parseLocalPostgameReport, unpackPace } from '../src/postgame.ts'
import { extractSaveFilesFromSourceBytes, readSaveEntry, recordingEntries } from '../src/save-source.ts'
import { validSpawnWeights } from '../src/spawn-weights.ts'
import { hasOpeningSave } from '../src/start-types.ts'

const embedded = Bun.embeddedFiles.find(file => (file as File).name === scoreWeightsFile)
const scoreWeights: ScoreWeights | null = embedded ? await embedded.json() : null
const spawnData = await Bun.embeddedFiles.find(file => (file as File).name === gameDataFiles.spawnWeights)?.json()
const spawnWeights = validSpawnWeights(spawnData) ? spawnData : null

export function localGameJson<T extends { report: CivupCompactPostgameReport }>(game: T) {
  const report = { ...game.report }
  const parsed = parseLocalPostgameReport(report)
  if (!parsed.spawns) delete report.spawns
  if (!parsed.ratings) delete report.ratings
  return JSON.stringify({ ...game, report })
}

export function analyzeRankedRecording(bytes: Uint8Array, state?: string, rankedAttempt?: string) {
  return {
    ...analyzeRankedReport('game.zip', bytes, scoreWeights, spawnWeights),
    localLogVersion: 2,
    ranked: state === '--reported' ? 'reported' : 'active',
    rankedAttempt,
  }
}

export function rankedPayload(bytes: Uint8Array, local: ReturnType<typeof analyzeLocalRecording>) {
  const entries = parseZipEntries(bytes)
  const saves = listAutosaveZipEntries(bytes, entries)
  const report = structuredClone(local.report)
  delete report.ratings
  delete report.spawns
  const names = new Set<string>()
  for (const p of report.players) {
    for (const id of p.identities) {
      if (id.playerName) names.add(id.playerName)
      if (id.observedSteamId) names.add(id.observedSteamId)
      id.playerName = null
      id.observedSteamId = null
    }
  }
  const redact = (value: string) => {
    for (const name of names) value = value.replaceAll(name, '[player]')
    return value
  }
  for (const ctx of report.contexts) ctx.mods = []
  if (report.events.values)
    report.events.values = report.events.values.map(v => (typeof v === 'string' ? redact(v) : v))
  for (const row of report.events.rows)
    for (const [i, v] of row.entries()) if (typeof v === 'string') row[i] = redact(v)
  const logs = []
  for (const entry of entries) {
    const name = entry.name.split('/').at(-1)!
    if (GAME_DETAIL_LOGS.has(name)) {
      logs.push({
        name,
        text: redact(new TextDecoder('latin1').decode(readZipEntryData(bytes, entry, inflateRawSync))),
      })
    }
  }
  const save = (turn: number) => {
    const entry = saves.findLast(s => s.gameTurn === turn)
    if (!entry) throw Error('Missing boundary save')
    return Buffer.from(readZipEntryData(bytes, entry, inflateRawSync)).toString('base64')
  }
  const last = report.coverage.turns.at(-1)!
  const samples =
    unpackPace(local.report.pace)?.players.flatMap(p =>
      p.log.filter(row => row.turn <= last).map(({ turn, metrics }) => ({ turn, metrics, slot: p.slot })),
    ) ?? []
  const payload = Bun.gzipSync(
    JSON.stringify({ version: 1, report, samples, logs, first: save(report.coverage.turns[0]!) }),
  )
  if (payload.length > 12 * 1024 * 1024) throw Error('Game details too large')
  return payload
}
function practiceGroups(bytes: Uint8Array) {
  const games = new Map<string, Set<string>>()
  let unassigned = false
  for (const entry of recordingEntries(bytes)) {
    const data = readSaveEntry(bytes, entry)
    try {
      const meta = parseCiv6SaveMetadata(data)
      const key = JSON.stringify([meta.gameRandomSeed, meta.mapRandomSeed])
      const names = games.get(key) ?? new Set<string>()
      names.add(entry.name)
      games.set(key, names)
    } catch {
      unassigned = true
    }
  }
  if (!games.size) throw Error('No readable saves')
  return { groups: [...games.values()], unassigned }
}

function localOptions(state: string | undefined, modifiedAt?: number) {
  if (state !== '--civ-running' && state !== '--civ-stopped') return undefined
  return { scoreWeights, spawnWeights, civRunning: state === '--civ-running', modifiedAt }
}

if (import.meta.main && process.argv[2] === 'query') {
  try {
    const { query } = await import('../src/query.ts')
    const output = await query(await Bun.stdin.text())
    await Bun.write(Bun.stdout, `${output}\n`)
  } catch {
    await Bun.write(Bun.stdout, '{"error":"query_failed"}\n')
  }
} else if (import.meta.main) {
  const [, , path, out, mode, state, extra] = process.argv
  const file = Bun.file(path!)
  const bytes = await file.bytes()
  if (mode === 'check') {
    await Bun.write(out!, localGameJson(JSON.parse(new TextDecoder().decode(bytes))))
  } else if (mode === 'open') {
    const name = /\.Civ6Save$/i.test(path!) ? 'game.Civ6Save' : 'game.zip'
    const options = localOptions(state, name === 'game.zip' ? undefined : file.lastModified)
    await Bun.write(out!, localGameJson(analyzeLocalRecording(name, bytes, undefined, options)))
  } else if (mode === 'ranked') {
    const local = analyzeRankedRecording(bytes, state, extra)
    await Bun.write(out!, localGameJson(local))
    await Bun.write(`${out!}.gz`, rankedPayload(bytes, local))
  } else {
    const { groups, unassigned } = practiceGroups(bytes)
    const options = localOptions(state)
    const ignoreLogs = groups.length !== 1 || unassigned
    for (const [i, names] of groups.entries()) {
      const local = analyzeLocalRecording(
        'game.zip',
        bytes,
        names,
        options || ignoreLogs ? { civRunning: true, ...options, unassigned, ignoreLogs } : undefined,
      )
      const target = i === 0 ? out! : `${out!}.${i}`
      if (
        extra === '--keep-opening' &&
        options &&
        !localStartsAllowed(options.civRunning, local.newestSaveAt) &&
        hasOpeningSave(local.report)
      ) {
        const [save] = extractSaveFilesFromSourceBytes('game.zip', bytes, { captureNames: names, limit: 1 })
        if (save) await Bun.write(`${target}.opening`, save.bytes)
      }
      await Bun.write(target, localGameJson({ ...local, localLogVersion: 2 }))
    }
  }
}
