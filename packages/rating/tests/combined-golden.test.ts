import type { CombinedGlobalState, CombinedModeState, CombinedRatingMode } from '../src/index.ts'
import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  applyCombinedReport,
  combinedGlobalPrior,
  combinedModePrior,
  combinedRankIndex,
  combinedRatingDay,
  combinedRP,
  hybridModeRank,
  hybridModeRP,
  PUBLIC_RATING_BANDS,
} from '../src/index.ts'

// Locally generated from a private data copy; never tracked. The test skips when it is absent.
const fixturePath =
  process.env.CIVUP_COMBINED_GOLDEN ?? join(import.meta.dir, '../../../.local/combined-golden/fixture.json')
const present = existsSync(fixturePath)

interface Fixture {
  start: number
  reports: Array<{
    mode: CombinedRatingMode
    t: number
    imported: boolean
    s9: boolean
    players: Array<[string, number]>
  }>
  players: Array<{
    id: string
    m: number
    v: number
    k: number
    e: number
    last: number
    s9: number
    bm: number
    bv: number
    rp: number
    role: number | null
    modes: Array<{ d: number; w: number; e: number; rp: number; rank: number }>
  }>
}

test.skipIf(!present)('combined engine replays the reference report stream exactly', () => {
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8')) as Fixture
  const modes = ['duel', 'duo', 'squad', 'ffa'] as const
  const globals = new Map<string, CombinedGlobalState>()
  const modeStates = new Map<string, CombinedModeState>()
  const s9 = new Map<string, number>()
  for (const report of fixture.reports) {
    const day = combinedRatingDay(report.t, fixture.start)
    const outcome = applyCombinedReport({
      mode: report.mode,
      day,
      imported: report.imported,
      players: report.players.map(([playerId, placement]) => ({
        playerId,
        placement,
        global: globals.get(playerId) ?? combinedGlobalPrior(),
        mode: modeStates.get(`${playerId}:${report.mode}`) ?? combinedModePrior(),
      })),
    })
    for (const row of outcome) {
      // Saved states pass through JSON, as engine_state does.
      globals.set(row.playerId, JSON.parse(JSON.stringify(row.global)))
      modeStates.set(`${row.playerId}:${report.mode}`, JSON.parse(JSON.stringify(row.mode)))
      if (report.s9) s9.set(row.playerId, (s9.get(row.playerId) ?? 0) + 1)
    }
  }
  const mismatches = { state: 0, rp: 0, role: 0, modeState: 0, modeRP: 0, modeRank: 0 }
  for (const expected of fixture.players) {
    const global = globals.get(expected.id)!
    const { m, v, k, e, last, bm, bv } = expected
    if (JSON.stringify(global) !== JSON.stringify({ m, v, k, e, last, bm, bv })) mismatches.state++
    if (combinedRP(global) !== expected.rp) mismatches.rp++
    const role = s9.get(expected.id) ? combinedRankIndex(combinedRP(global), global.e) : null
    if (role !== expected.role) mismatches.role++
    modes.forEach((mode, index) => {
      const want = expected.modes[index]!
      const state = modeStates.get(`${expected.id}:${mode}`) ?? combinedModePrior()
      if (state.d !== want.d || state.w !== want.w || state.e !== want.e) mismatches.modeState++
      if (hybridModeRP(global, state) !== want.rp) mismatches.modeRP++
      const band = hybridModeRank(global, state)
      if ((band ? PUBLIC_RATING_BANDS.indexOf(band) : -1) !== want.rank) mismatches.modeRank++
    })
  }
  expect(globals.size).toBe(fixture.players.length)
  expect(mismatches).toEqual({ state: 0, rp: 0, role: 0, modeState: 0, modeRP: 0, modeRank: 0 })
})
