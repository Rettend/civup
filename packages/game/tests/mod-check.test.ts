import type { InstalledMod } from '../src/index.ts'
import { describe, expect, test } from 'bun:test'
import { compareMods, modCheckItems, parseModCheckReport, requiredMods, summarizeModCheck } from '../src/index.ts'

const live = requiredMods('live')
const beta = requiredMods('beta')
const liveVersion = live[0]!.version!
const betaVersion = beta[0]!.version!
const bbgId = 'cb84075d-5007-4207-b662-c35a5f7be260'
const betaId = 'cb84075d-5007-4207-b662-c35a5f7be255'
const ids = [
  bbgId,
  '619ac86e-d99d-4bf3-b8f0-8c5b8c402567',
  'c88cba8b-8311-4d35-90c3-51a4a5d66542',
  '1745e7c5-caca-4aaa-bd3f-82e691b80e3a',
]
const mod = (id: string, version: number, extra: Partial<InstalledMod> = {}): InstalledMod => ({
  id,
  version,
  name: 'Test mod',
  enabled: true,
  gameplay: true,
  ...extra,
})
const complete = () => ids.map((id, index) => mod(id, live[index]!.version ?? 1))

describe('compareMods', () => {
  test('passes when every required mod is on at the expected version', () => {
    const result = compareMods(complete(), live)
    expect(result.required.map(r => r.state)).toEqual(['ok', 'ok', 'ok', 'ok'])
    expect(result.extra).toEqual([])
  })

  test('reports a missing, turned off and wrong version mod', () => {
    const mods = complete()
    mods[0] = mod(bbgId, liveVersion - 1)
    mods[1] = { ...mods[1]!, enabled: false }
    mods.pop()
    const result = compareMods(mods, live)
    expect(result.required.map(r => r.state)).toEqual(['version', 'off', 'ok', 'missing'])
    expect(result.required[0]!.found).toBe(liveVersion - 1)
  })

  test('counts the other BBG build turned on as the wrong version', () => {
    const mods = complete().slice(1)
    mods.push(mod(betaId.toUpperCase(), betaVersion))
    expect(compareMods(mods, live).required[0]).toMatchObject({ state: 'version', found: betaVersion })
    expect(compareMods(complete(), beta).required[0]).toMatchObject({ state: 'version', found: liveVersion })
  })

  test('accepts any beta copy of the expected version or a later patch', () => {
    const withBbg = (copy: InstalledMod) => [copy, ...complete().slice(1)]
    const state = (copy: InstalledMod) => compareMods(withBbg(copy), beta).required[0]!.state
    expect(state(mod(betaId, betaVersion))).toBe('ok')
    expect(state(mod('cb84075d-5007-4207-b662-c35a5f7be2a9', betaVersion + 1))).toBe('ok')
    expect(state(mod(betaId, betaVersion + 100))).toBe('version')
    expect(state(mod(betaId, betaVersion, { enabled: false }))).toBe('off')
    expect(compareMods(withBbg(mod(betaId, betaVersion + 1)), beta).extra).toEqual([])
  })

  test('accepts the live BBG or its beta outside a lobby', () => {
    const either = requiredMods()
    expect(compareMods(complete(), either).required[0]!.state).toBe('ok')
    const mods = [mod(bbgId, liveVersion, { enabled: false }), mod(betaId, betaVersion + 1), ...complete().slice(1)]
    expect(compareMods(mods, either)).toMatchObject({
      extra: [],
      required: [{ state: 'ok', found: betaVersion + 1 }, {}, {}, {}],
    })
  })

  test('accepts one good copy when an outdated copy is also installed', () => {
    const mods = [...complete(), mod(bbgId, 70400, { enabled: false })]
    expect(compareMods(mods, live).required[0]!.state).toBe('ok')
  })

  test('flags extra gameplay mods but not UI mods or turned off mods', () => {
    const mods = [
      ...complete(),
      mod('synthetic-gameplay', 1),
      mod('synthetic-ui', 1, { gameplay: false }),
      mod('synthetic-off', 1, { enabled: false }),
      mod('2a0aa96a-a31c-4ce2-87ec-09152f6f3e00', 201),
    ]
    expect(compareMods(mods, live).extra.map(m => m.id)).toEqual(['synthetic-gameplay'])
  })
})

describe('mod check report', () => {
  test('ranks wrong game mods as problems and setup gaps as warnings', () => {
    expect(
      summarizeModCheck(modCheckItems({ mods: complete(), bge: { installed: true, update: false }, logging: true })),
    ).toEqual({
      status: 'ok',
      items: [],
    })
    expect(
      summarizeModCheck(modCheckItems({ mods: complete(), bge: { installed: true, update: true }, logging: false })),
    ).toEqual({ status: 'warning', items: ['bge-update', 'logging-off'] })
    expect(summarizeModCheck(modCheckItems({ mods: [], bge: null, logging: null })).status).toBe('problem')
    expect(modCheckItems({ mods: null, bge: { installed: false, update: false }, logging: null })).toEqual([
      'mods-unreadable',
      'bge-missing',
    ])
  })

  test('accepts only known items and recomputes the status', () => {
    expect(parseModCheckReport({ status: 'ok', items: ['extra-mods', 'logging-off', 'extra-mods'] })).toEqual({
      status: 'problem',
      items: ['extra-mods', 'logging-off'],
    })
    expect(parseModCheckReport({ items: ['mod list please'] })).toBeNull()
    expect(parseModCheckReport({ items: 'bbg-off' })).toBeNull()
    expect(parseModCheckReport(null)).toBeNull()
  })
})
