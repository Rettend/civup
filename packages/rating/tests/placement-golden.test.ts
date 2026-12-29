import type { ModelPlayer, PlacementState } from '../src/index.ts'
import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  combinedRP,
  placementOpening,
  placementPrior,
  placementRP,
  placementS8ToS9Overall,
  placementWinChances,
  updateModel,
  updatePlacement,
  SHARED_V1_PARAMS,
} from '../src/index.ts'

const path =
  process.env.CIVUP_PLACEMENT_GOLDEN ?? join(import.meta.dir, '../../../.local/placement-golden/fixture.json')

interface Snapshot extends PlacementState {
  id: number
  scope: string
  sigma: number
  rp: number
}

interface Fixture {
  reports: Array<{
    mode: string
    ids: number[]
    n: number
    day: number
    seq: number
    imported: boolean
    globalWin?: number
    modeWin?: number
  }>
  before: Snapshot[]
  opening: Snapshot[]
  end: Snapshot[]
}

test.skipIf(!existsSync(path))('placement matches every overall and mode rating across the opening', () => {
  const fixture = JSON.parse(readFileSync(path, 'utf8')) as Fixture
  const states = new Map<string, PlacementState>()
  const firstDays = new Map<string, number>()
  // The previous season's overall ratings under shared-v1, replayed from the same reports.
  const shared = new Map<number, ModelPlayer & { e: number }>()

  function verify(rows: Snapshot[]) {
    expect(states.size).toBe(rows.length)
    for (const { id, scope, ...expected } of rows) {
      const state = states.get(`${scope}:${id}`)!
      expect({ ...state, sigma: Math.sqrt(state.v), rp: placementRP(state) }).toEqual(expected)
    }
  }

  let opened = false
  for (const report of fixture.reports) {
    if (report.seq && !opened) {
      verify(fixture.before)
      expect(shared.size).toBe([...states.keys()].filter(key => key.startsWith('global:')).length)
      for (const [key, state] of states) {
        const opening = placementOpening(state, firstDays.get(key)!)
        if (!key.startsWith('global:')) {
          states.set(key, opening)
          continue
        }
        const closing = shared.get(Number(key.slice('global:'.length)))!
        expect(closing.k).toBe(state.k)
        expect(closing.e).toBe(state.e)
        const converted = placementS8ToS9Overall(opening, closing.m)
        expect(placementRP(converted)).toBeLessThanOrEqual(combinedRP(closing) + 100)
        states.set(key, converted)
      }
      verify(fixture.opening)
      opened = true
    }
    if (!opened) {
      const players = report.ids.map(id => shared.get(id) ?? { m: 0, v: 2.25, k: 0, e: 0, last: 0, d: 0, w: 0 })
      const sides = []
      for (let i = 0; i < players.length; i += report.n) sides.push(players.slice(i, i + report.n))
      const updated = updateModel(SHARED_V1_PARAMS, { sides, day: report.day, imported: report.imported }).flat()
      report.ids.forEach((id, i) =>
        shared.set(id, {
          m: updated[i]!.m,
          v: updated[i]!.v,
          d: 0,
          w: 0,
          k: players[i]!.k + 1,
          e: players[i]!.e + (report.imported ? 0.5 : 1),
          last: report.day,
        }),
      )
    }
    for (const scope of ['global', report.mode]) {
      const keys = report.ids.map(id => `${scope}:${id}`)
      const players = keys.map(key => {
        if (!states.has(key)) firstDays.set(key, report.day)
        return states.get(key) ?? placementPrior(opened ? 0 : report.day)
      })
      const sides = []
      for (let i = 0; i < players.length; i += report.n) sides.push(players.slice(i, i + report.n))
      if (opened) {
        const win = scope === 'global' ? report.globalWin : report.modeWin
        expect(placementWinChances(sides, report.day)[0]).toBe(win)
      }
      const updated = updatePlacement(sides, report.day, report.imported).flat()
      keys.forEach((key, i) => states.set(key, updated[i]!))
    }
  }
  expect(opened).toBe(true)
  verify(fixture.end)
})
