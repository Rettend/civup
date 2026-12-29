import type { RankedRoleConfig } from '../../src/services/ranked/roles.ts'
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test'
import { getLobbyRankGateError } from '../../src/services/lobby/rank-gate.ts'
import {
  loadRankedRoleDisplay,
  RANKED_ROLE_DISPLAY_FAILURE_BACKOFF_MS,
  RANKED_ROLE_DISPLAY_KEY_PREFIX,
  RANKED_ROLE_DISPLAY_MAX_AGE_MS,
  resetRankedRoleDisplayBackoff,
} from '../../src/services/ranked/role-display.ts'
import { buildRankedRoleVisuals } from '../../src/services/ranked/roles.ts'
import { createTestKv } from '../helpers/test-env.ts'

const originalFetch = globalThis.fetch
const GUILD_ID = '90000000000000001'
const TOP_ROLE_ID = '10000000000000001'
const LOW_ROLE_ID = '10000000000000002'
const NOW = 10_000_000

let fetchCount = 0

beforeEach(() => {
  spyOn(console, 'warn').mockImplementation(() => {})
  fetchCount = 0
  resetRankedRoleDisplayBackoff()
})

afterEach(() => {
  ;(console.warn as unknown as { mockRestore: () => void }).mockRestore()
  globalThis.fetch = originalFetch
  resetRankedRoleDisplayBackoff()
})

function config(overrides: Partial<RankedRoleConfig> = {}): RankedRoleConfig {
  return {
    tiers: [
      { roleId: TOP_ROLE_ID, label: 'Stored Top', color: '#111111' },
      { roleId: LOW_ROLE_ID, label: 'Stored Low', color: '#222222' },
      { roleId: null, label: null, color: null },
    ],
    ...overrides,
  }
}

function mockRoles(roles: Array<{ id: string; name: string; color: number }>) {
  globalThis.fetch = (async () => {
    fetchCount += 1
    return new Response(JSON.stringify(roles), { status: 200, headers: { 'Content-Type': 'application/json' } })
  }) as unknown as typeof fetch
}

function mockFailure() {
  globalThis.fetch = (async () => {
    fetchCount += 1
    return new Response('unavailable', { status: 503 })
  }) as unknown as typeof fetch
}

async function seedCache(
  kv: KVNamespace,
  lastSuccessAt: number,
  roles: Record<string, { name: string; color: string | null }>,
) {
  await kv.put(`${RANKED_ROLE_DISPLAY_KEY_PREFIX}${GUILD_ID}`, JSON.stringify({ version: 1, lastSuccessAt, roles }))
}

describe('ranked role display', () => {
  test('uses a fresh, complete cache without calling Discord', async () => {
    const kv = createTestKv()
    await seedCache(kv, NOW - 1000, {
      [TOP_ROLE_ID]: { name: 'Top', color: '#C92A2A' },
      [LOW_ROLE_ID]: { name: 'Low', color: '#70BCE8' },
    })
    mockFailure()

    const display = await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW })

    expect(fetchCount).toBe(0)
    expect(display.get(LOW_ROLE_ID)).toEqual({ name: 'Low', color: '#70BCE8' })
  })

  test('loads Discord roles when the cache is stale and stores them', async () => {
    const kv = createTestKv()
    await seedCache(kv, NOW - RANKED_ROLE_DISPLAY_MAX_AGE_MS, {
      [TOP_ROLE_ID]: { name: 'Old Top', color: '#E7B080' },
      [LOW_ROLE_ID]: { name: 'Old Low', color: '#E7B080' },
    })
    mockRoles([
      { id: TOP_ROLE_ID, name: 'Top', color: 0xc92a2a },
      { id: LOW_ROLE_ID, name: 'Low', color: 0x70bce8 },
      { id: '10000000000000099', name: 'Other', color: 0x123456 },
    ])

    const display = await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW })

    expect(fetchCount).toBe(1)
    expect(display.get(LOW_ROLE_ID)).toEqual({ name: 'Low', color: '#70BCE8' })
    const stored = (await kv.get(`${RANKED_ROLE_DISPLAY_KEY_PREFIX}${GUILD_ID}`, 'json')) as any
    expect(stored.version).toBe(1)
    expect(stored.lastSuccessAt).toBe(NOW)
    expect(Object.keys(stored.roles).sort()).toEqual([TOP_ROLE_ID, LOW_ROLE_ID].sort())

    await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW + 1000 })
    expect(fetchCount).toBe(1)
  })

  test('loads Discord roles when a needed role is missing from a fresh cache', async () => {
    const kv = createTestKv()
    const divisionRoleId = '10000000000000003'
    await seedCache(kv, NOW - 1000, {
      [TOP_ROLE_ID]: { name: 'Top', color: '#C92A2A' },
      [LOW_ROLE_ID]: { name: 'Low', color: '#70BCE8' },
    })
    mockRoles([
      { id: TOP_ROLE_ID, name: 'Top', color: 0xc92a2a },
      { id: LOW_ROLE_ID, name: 'Low', color: 0x70bce8 },
      { id: divisionRoleId, name: 'Low II', color: 0x5599dd },
    ])

    const display = await loadRankedRoleDisplay(
      kv,
      'token',
      GUILD_ID,
      config({ divisionPolicy: { version: 'combined-v1', roleIdsByMinimum: { '0': divisionRoleId } } }),
      { now: NOW },
    )

    expect(fetchCount).toBe(1)
    expect(display.get(divisionRoleId)).toEqual({ name: 'Low II', color: '#5599DD' })
  })

  test('remembers roles Discord no longer has instead of loading them on every request', async () => {
    const kv = createTestKv()
    mockRoles([{ id: TOP_ROLE_ID, name: 'Top', color: 0xc92a2a }])

    await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW })
    await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW + 1000 })

    expect(fetchCount).toBe(1)
  })

  test('keeps stale cached roles when Discord fails, and waits before asking again', async () => {
    const kv = createTestKv()
    await seedCache(kv, NOW - 30 * 24 * 60 * 60 * 1000, { [LOW_ROLE_ID]: { name: 'Low', color: '#70BCE8' } })
    mockFailure()

    const display = await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW })
    expect(display.get(LOW_ROLE_ID)).toEqual({ name: 'Low', color: '#70BCE8' })
    expect(fetchCount).toBe(1)

    await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW + 1000 })
    expect(fetchCount).toBe(1)

    await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW + RANKED_ROLE_DISPLAY_FAILURE_BACKOFF_MS })
    expect(fetchCount).toBe(2)
  })

  test('returns no colors when Discord fails and nothing is cached', async () => {
    const kv = createTestKv()
    mockFailure()

    const display = await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW })
    const visuals = buildRankedRoleVisuals(config(), display)

    expect(display.size).toBe(0)
    expect(visuals.map(visual => visual.color)).toEqual([null, null])
    expect(visuals.map(visual => visual.label)).toEqual(['Stored Top', 'Stored Low'])
  })

  test('treats Discord color 0 as no color', async () => {
    const kv = createTestKv()
    mockRoles([
      { id: TOP_ROLE_ID, name: 'Top', color: 0 },
      { id: LOW_ROLE_ID, name: 'Low', color: 0x70bce8 },
    ])

    const display = await loadRankedRoleDisplay(kv, 'token', GUILD_ID, config(), { now: NOW })

    expect(display.get(TOP_ROLE_ID)).toEqual({ name: 'Top', color: null })
  })
})

describe('ranked role visuals', () => {
  test('never use the color saved at setup', () => {
    const visuals = buildRankedRoleVisuals(config())

    expect(visuals).toEqual([
      { tier: 'tier1', rank: 1, roleId: TOP_ROLE_ID, label: 'Stored Top', color: null },
      { tier: 'tier2', rank: 2, roleId: LOW_ROLE_ID, label: 'Stored Low', color: null },
    ])
  })

  test('use live Discord names and colors', () => {
    const visuals = buildRankedRoleVisuals(config(), new Map([[LOW_ROLE_ID, { name: 'Low', color: '#70BCE8' }]]))

    expect(visuals[1]).toMatchObject({ label: 'Low', color: '#70BCE8' })
    expect(visuals[0]).toMatchObject({ label: 'Stored Top', color: null })
  })

  test('list the division roles of each tier', () => {
    const tiers = ['1', '2', '3', '4', '5'].map(n => ({
      roleId: `2000000000000000${n}`,
      label: `Tier ${n}`,
      color: '#ABCDEF',
    }))
    const roleIdsByMinimum = {
      '0': '30000000000000000',
      '600': '30000000000000600',
      '700': '30000000000000700',
      '1500': '30000000000001500',
    }
    const visuals = buildRankedRoleVisuals(
      { tiers, divisionPolicy: { version: 'combined-v1', roleIdsByMinimum } },
      new Map([
        ['30000000000000600', { name: 'Tier 4 Live III', color: '#123456' }],
        ['30000000000001500', { name: 'Top Live', color: null }],
      ]),
    )

    expect(visuals[0]?.divisions).toEqual([
      { division: 0, minimum: 1500, roleId: '30000000000001500', label: 'Top Live', color: null },
    ])
    expect(visuals[3]?.divisions).toEqual([
      { division: 3, minimum: 600, roleId: '30000000000000600', label: 'Tier 4 Live III', color: '#123456' },
      { division: 2, minimum: 700, roleId: '30000000000000700', label: 'Tier 4 II', color: null },
    ])
    expect(visuals[4]?.divisions).toEqual([
      { division: 0, minimum: 0, roleId: '30000000000000000', label: 'Tier 5', color: null },
    ])
    expect(visuals[2]?.divisions).toEqual([])
  })

  test('rank limit messages use the live role name when it is known', () => {
    const display = new Map([[TOP_ROLE_ID, { name: 'Top', color: null }]])

    expect(getLobbyRankGateError({ minRole: 'tier1', maxRole: null }, config(), 'tier2', display)).toBe(
      'This lobby requires at least Top.',
    )
    expect(getLobbyRankGateError({ minRole: null, maxRole: 'tier2' }, config(), 'tier1', display)).toBe(
      'This lobby allows up to Stored Low.',
    )
  })
})
