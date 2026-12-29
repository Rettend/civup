import type { LobbyState } from '../../src/services/lobby/types.ts'
import { expect, test } from 'bun:test'
import { divisionRankPolicies, playerRatings, players, seasons } from '@civup/db'
import { buildLobbySnapshotFromSessionRecord } from '../../src/services/activity/session-state.ts'
import {
  createEmptySlots,
  DEFAULT_DRAFT_CONFIG,
  normalizeDraftConfigForMode,
} from '../../src/services/lobby/normalize.ts'
import { loadMatchOpponentTiers } from '../../src/services/ranked/match-tiers.ts'
import { loadPlayerRankAssignments } from '../../src/services/ranked/player-ranks.ts'
import { resolveRankGuildId } from '../../src/services/ranked/rank-source.ts'
import { validateSessionJoin } from '../../src/services/session/join-policy.ts'
import { buildOpenSessionRecordFromLobby } from '../../src/session-runtime/session-record.ts'
import { setRankProof } from '../helpers/rank-proof.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

async function seedHeldRanks() {
  const { db, sqlite } = await createTestDatabase()
  await db.insert(players).values(['held', 'plain', 'none'].map(id => ({ id, displayName: id, createdAt: 0 })))
  await db.insert(seasons).values({
    id: 's9',
    name: 'Season 9',
    seasonNumber: 9,
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
  })
  await db.insert(playerRatings).values([
    { playerId: 'held', mode: 'duel', publicRating: 1550, effectiveGames: 100 },
    { playerId: 'plain', mode: 'ffa', publicRating: 1000, effectiveGames: 100 },
  ])
  await setRankProof(db, { seasonId: 's9', playerId: 'held', mode: 'duel', seasonGames: 30, tier2: 3, tier3: 3 })
  return { db, sqlite }
}

function appLobby(overrides: Partial<LobbyState> = {}): LobbyState {
  const slots = createEmptySlots('2v2')
  slots[0] = 'held'
  return {
    id: 'app-lobby',
    mode: '2v2',
    hostId: 'held',
    guildId: null,
    channelId: null,
    messageId: null,
    status: 'open',
    matchId: null,
    steamLobbyLink: null,
    minRole: null,
    maxRole: null,
    slots,
    memberPlayerIds: ['held'],
    lastArrange: null,
    lastActivityAt: 0,
    draftConfig: normalizeDraftConfigForMode('2v2', DEFAULT_DRAFT_CONFIG, slots.length),
    createdAt: 0,
    updatedAt: 0,
    revision: 1,
    ...overrides,
  }
}

const actor = (userId: string) => ({ userId, displayName: userId, avatarUrl: null })

test('a lobby without a Discord server reads ranks from the server with the active division policy', async () => {
  const { db, sqlite } = await createTestDatabase()
  const kv = createTestKv()
  try {
    expect(await resolveRankGuildId(db, createTestKv(), null)).toBeNull()
    await db.insert(seasons).values({ id: 's9', name: 'Season 9', seasonNumber: 9, startsAt: 0, active: true })
    await db.insert(divisionRankPolicies).values([
      { guildId: 'ladder', seasonId: 's9', version: 'v', phase: 'active', configJson: '{}', updatedAt: 1 },
      { guildId: 'draft-only', seasonId: 's9', version: 'v', phase: 'prepared', configJson: '{}', updatedAt: 2 },
    ])
    expect(await resolveRankGuildId(db, kv, null)).toBe('ladder')
    // Lobbies made in Discord keep their own server.
    expect(await resolveRankGuildId(db, kv, 'other-server')).toBe('other-server')
  } finally {
    sqlite.close()
  }
})

test('without a division policy, app lobbies show held ranks and enforce rank limits on them', async () => {
  const { db, sqlite } = await seedHeldRanks()
  const kv = createTestKv()
  try {
    const ids = ['held', 'plain', 'none']
    expect(await loadPlayerRankAssignments(db, kv, null, ids)).toEqual(
      await loadPlayerRankAssignments(db, kv, 'guild', ids),
    )
    expect([...(await loadMatchOpponentTiers(db, kv, null, ids))].sort()).toEqual([
      ['held', 'tier2'],
      ['plain', 'tier3'],
    ])

    const record = buildOpenSessionRecordFromLobby(appLobby({ minRole: 'tier2' }), [
      { playerId: 'held', displayName: 'held', avatarUrl: null, joinedAt: 0 },
    ])
    const snapshot = await buildLobbySnapshotFromSessionRecord(db, kv, record)
    expect(snapshot.entries[0]?.rankedRole).toMatchObject({ tier: 'tier2' })

    const host = {
      ...record,
      roster: { ...record.roster, participants: [], slots: record.roster.slots.map(() => null) },
    }
    expect(await validateSessionJoin(db, kv, host, actor('held'))).toBeNull()
    const blocked = await validateSessionJoin(db, kv, host, actor('plain'))
    expect(blocked?.status).toBe(403)
    expect(await blocked?.json()).toEqual({ error: expect.stringContaining('This lobby requires at least') })
  } finally {
    sqlite.close()
  }
})
