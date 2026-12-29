import { afterEach, describe, expect, test } from 'bun:test'
import { divisionRankPolicies, divisionRankStates, players, ratingMutationLeases, seasons } from '@civup/db'
import { OVERALL_RANK_POLICY_VERSION, resolveOverallRank } from '@civup/rating'
import { runRankedRoleMaintenance } from '../../src/maintenance/ranked-role-maintenance.ts'
import { setRankedRoleCurrentRoles } from '../../src/services/ranked/roles.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const GUILD_ID = '111111111111111111'
const SECOND_GUILD_ID = '222222222222222222'
const NOW = 1_700_000_000_000
const ROLE_IDS = {
  tier5: '11111111111111111',
  tier4: '22222222222222222',
  tier3: '33333333333333333',
  tier2: '44444444444444444',
  tier1: '55555555555555555',
} as const
const originalFetch = globalThis.fetch

afterEach(() => {
  globalThis.fetch = originalFetch
})

describe('ranked role maintenance', () => {
  test.each([1, 2])(
    'hourly maintenance discovers %i active division queues and shares its drain budget',
    async guildCount => {
      const { db, sqlite } = await createTestDatabase()
      const kv = createTestKv()
      const guildIds = [GUILD_ID, SECOND_GUILD_ID].slice(0, guildCount)
      try {
        await db.insert(seasons).values({
          id: 'season',
          name: 'Season',
          seasonNumber: 1,
          startsAt: 0,
          active: true,
          ratingSystem: 'rp',
          publicReadsEnabled: true,
          isolatedRatingsEnabled: true,
        })
        await db.insert(divisionRankPolicies).values(
          guildIds.map(guildId => ({
            guildId,
            seasonId: 'season',
            version: OVERALL_RANK_POLICY_VERSION,
            phase: 'active',
            configJson: JSON.stringify({
              preparation: {
                sourceRoleIds: Object.values(ROLE_IDS),
                roleIdsByMinimum: { 900: ROLE_IDS.tier5 },
                unrankedRoleId: '66666666666666666',
              },
            }),
            memberScanComplete: true,
            nextMemberScanAt: NOW + 86_400_000,
            updatedAt: NOW,
          })),
        )
        const result = resolveOverallRank({
          modes: [{ mode: 'duel', rating: 900, effectiveGames: 20, proof: null }],
        })
        const ids = Array.from({ length: 40 }, (_, index) => `player-${index.toString().padStart(2, '0')}`)
        await db.insert(players).values(ids.map(id => ({ id, displayName: 'Player', createdAt: 0 })))
        await db.insert(divisionRankStates).values(
          guildIds.flatMap(guildId =>
            ids.map(playerId => ({
              guildId,
              playerId,
              sourceRevision: 0,
              resultJson: JSON.stringify({ ...result, playerId }),
              desiredRoleId: ROLE_IDS.tier5,
              pending: true,
              projectionPending: true,
            })),
          ),
        )
        sqlite.exec('UPDATE division_rank_states SET pending_since = 12345')
        globalThis.fetch = async input => {
          const request = input instanceof Request ? input : new Request(input)
          return request.method === 'GET' ? Response.json({ roles: [] }) : new Response(null, { status: 204 })
        }
        const env = { DB: createSqliteD1Database(sqlite), KV: kv, DISCORD_TOKEN: 'token' } as any
        const first = await runRankedRoleMaintenance(env, 'hourly', NOW)
        expect(first.guilds).toBe(guildCount)
        // Each successful delivery also publishes once: 32 players use 64 work
        // units across the entire request, including when two guilds are queued.
        expect(first.appliedDiscordChanges).toBe(32)
        expect(first.pendingDiscordChanges).toBe(40 * guildCount - first.appliedDiscordChanges)
        for (const guildId of guildIds) {
          const delivered = sqlite
            .query('SELECT count(*) AS count FROM division_rank_states WHERE guild_id = ? AND pending = 0')
            .get(guildId) as { count: number }
          expect(delivered.count).toBe(32 / guildCount)
        }
        expect(first.oldestPendingAt).toBe(12345)
        expect(first.divisionSchedules).toHaveLength(guildCount)
        for (const schedule of first.divisionSchedules) expect(schedule.nextAlarmAt).toBeGreaterThan(NOW)
        let settled = first
        for (let pass = 0; pass < 3 && settled.pendingDiscordChanges > 0; pass++)
          settled = await runRankedRoleMaintenance(env, 'hourly', NOW)
        expect(settled.pendingDiscordChanges).toBe(0)
        expect(settled.pendingDivisionProjections).toBe(0)
        expect(settled.oldestPendingAt).toBeNull()
        expect(settled.divisionSchedules).toEqual(guildIds.map(guildId => ({ guildId, nextAlarmAt: null })))
      } finally {
        sqlite.close()
      }
    },
  )

  test('reports blocked division work even when no Discord changes are queued', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await setRankedRoleCurrentRoles(kv, GUILD_ID, ROLE_IDS)
      await db.insert(seasons).values({
        id: 'season',
        name: 'Season',
        seasonNumber: 1,
        startsAt: 0,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        isolatedRatingsEnabled: true,
      })
      await db.insert(players).values({ id: 'player', displayName: 'Player', createdAt: 0 })
      await db.insert(divisionRankPolicies).values({
        guildId: GUILD_ID,
        seasonId: 'season',
        version: 'best-mode-one-division-v2',
        phase: 'active',
        configJson: JSON.stringify({
          preparation: {
            sourceRoleIds: Object.values(ROLE_IDS),
            roleIdsByMinimum: { 0: ROLE_IDS.tier5 },
            unrankedRoleId: '66666666666666666',
          },
        }),
        memberScanComplete: true,
        nextMemberScanAt: NOW + 86_400_000,
        updatedAt: NOW,
      })
      await db.insert(divisionRankStates).values({
        guildId: GUILD_ID,
        playerId: 'player',
        nextCheckAt: 0,
        pending: true,
        projectionPending: true,
      })
      await db.insert(ratingMutationLeases).values({ id: 'running', matchId: 'match', generation: 0, createdAt: NOW })
      globalThis.fetch = async () => {
        throw new Error('Blocked maintenance must not contact Discord.')
      }
      const env = { DB: createSqliteD1Database(sqlite), KV: kv, DISCORD_TOKEN: 'token' } as any
      const result = await runRankedRoleMaintenance(env, 'sync', NOW)
      expect(result.blockedGuilds).toEqual([{ guildId: GUILD_ID, reason: 'rating-writers' }])
      expect(result.pendingDiscordChanges).toBe(1)
      expect(result.pendingDivisionCalculations).toBe(1)
      expect(result.pendingDivisionProjections).toBe(1)
      expect(result.attemptedDiscordChanges).toBe(0)
      await db.delete(divisionRankStates)
      const empty = await runRankedRoleMaintenance(env, 'sync', NOW)
      expect(empty.pendingDiscordChanges).toBe(0)
      expect(empty.blockedGuilds).toHaveLength(1)
    } finally {
      sqlite.close()
    }
  })
})
