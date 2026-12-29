import { describe, expect, test } from 'bun:test'
import { matches, matchParticipants, players } from '@civup/db'
import { headToHeadEmbed } from '../../src/embeds/head-to-head.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

const HERO_ID = '100020000000000001'
const MATE_ID = '100020000000000002'
const RIVAL_ID = '100020000000000003'
const OTHER_ID = '100020000000000004'
const EXTRA_ID = '100020000000000005'

type TestDb = Awaited<ReturnType<typeof createTestDatabase>>['db']

describe('head-to-head embed', () => {
  test('shows the record, modes, leaders and recent matches against an opponent', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db)
      await seedDuel(db, 'duel-1', Date.UTC(2026, 0, 1), 1, 'rome-trajan')
      await seedDuel(db, 'duel-2', Date.UTC(2026, 0, 2), 2, 'rome-trajan')
      await seedDuel(db, 'duel-3', Date.UTC(2026, 0, 3), 1, 'japan-hojo-tokimune')
      await seedMatch(db, 'team-against', '2v2', Date.UTC(2026, 0, 4), [
        row(HERO_ID, 0, 1, 'babylon-hammurabi'),
        row(MATE_ID, 0, 1, 'rome-trajan'),
        row(RIVAL_ID, 1, 2, 'russia-peter'),
        row(OTHER_ID, 1, 2, 'macedon-alexander'),
      ])
      await seedMatch(db, 'team-with', '2v2', Date.UTC(2026, 0, 5), [
        row(HERO_ID, 0, 2, 'rome-trajan'),
        row(RIVAL_ID, 0, 2, 'russia-peter'),
        row(MATE_ID, 1, 1, 'babylon-hammurabi'),
        row(OTHER_ID, 1, 1, 'macedon-alexander'),
      ])

      const embed = (
        await headToHeadEmbed(db, {
          playerId: HERO_ID,
          withIds: [],
          againstIds: [RIVAL_ID],
          mode: 'all',
          season: 'current',
        })
      ).toJSON()

      expect(embed.title).toBe('Hero vs Rival')
      expect(embed.description).toBe('**3 W, 1 L, 75%**\nCurrent')
      expect(field(embed, 'Modes')).toBe('1v1: 2 W, 1 L\n2v2: 1 W, 0 L')
      expect(field(embed, "Hero's Leaders")?.split('\n')[0]).toEndWith('Trajan, 2 games, 1 W')
      const recent = field(embed, 'Recent Matches')?.split('\n') ?? []
      expect(recent).toHaveLength(4)
      expect(recent[0]).toStartWith(`<t:${Date.UTC(2026, 0, 4) / 1000}:d> 2v2 **W** `)
      expect(recent[0]).toContain('Hammurabi vs ')
      expect(recent[0]).toContain('Peter')
      expect(recent[0]).toEndWith('`team-against`')
      expect(recent[2]).toContain(' **L** ')
      expect(JSON.stringify(embed)).not.toContain('team-with')
    } finally {
      sqlite.close()
    }
  })

  test('names teammates in the title and only counts matches on the same team', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db)
      await seedMatch(db, 'team-against', '2v2', Date.UTC(2026, 0, 4), [
        row(HERO_ID, 0, 2, 'babylon-hammurabi'),
        row(MATE_ID, 0, 2, 'rome-trajan'),
        row(RIVAL_ID, 1, 1, 'russia-peter'),
        row(OTHER_ID, 1, 1, 'macedon-alexander'),
      ])
      await seedDuel(db, 'duel-1', Date.UTC(2026, 0, 1), 1, 'rome-trajan')

      const embed = (
        await headToHeadEmbed(db, {
          playerId: HERO_ID,
          withIds: [MATE_ID],
          againstIds: [RIVAL_ID, OTHER_ID],
          mode: '2v2',
          season: 'current',
        })
      ).toJSON()

      expect(embed.title).toBe('Hero and Mate vs Rival and Other')
      expect(embed.description).toBe('**0 W, 1 L, 0%**\nCurrent, 2v2')
      expect(field(embed, 'Modes')).toBeUndefined()
      expect(field(embed, 'Recent Matches')).toContain('`team-against`')
    } finally {
      sqlite.close()
    }
  })

  test('counts a free-for-all win when the player finished ahead of every opponent', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db)
      await seedMatch(db, 'ffa-1', 'ffa', Date.UTC(2026, 0, 1), [
        row(EXTRA_ID, null, 1, 'macedon-alexander'),
        row(HERO_ID, null, 2, 'rome-trajan'),
        row(RIVAL_ID, null, 3, 'russia-peter'),
      ])

      const embed = (
        await headToHeadEmbed(db, {
          playerId: HERO_ID,
          withIds: [],
          againstIds: [RIVAL_ID],
          mode: 'all',
          season: 'current',
        })
      ).toJSON()

      expect(embed.description).toStartWith('**1 W, 0 L, 100%**')
      expect(field(embed, 'Recent Matches')).toContain(' **W** ')
    } finally {
      sqlite.close()
    }
  })

  test('shows an unknown result when no chosen free-for-all opponent has a placement', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db)
      await seedMatch(db, 'ffa-unplaced', 'ffa', Date.UTC(2026, 0, 1), [
        row(EXTRA_ID, null, 1, 'macedon-alexander'),
        row(HERO_ID, null, 2, 'rome-trajan'),
        row(RIVAL_ID, null, null, 'russia-peter'),
      ])

      const embed = (
        await headToHeadEmbed(db, {
          playerId: HERO_ID,
          withIds: [],
          againstIds: [RIVAL_ID],
          mode: 'all',
          season: 'current',
        })
      ).toJSON()

      expect(embed.description).toStartWith('**0 W, 0 L**')
      expect(field(embed, 'Recent Matches')).toContain(' **?** ')
    } finally {
      sqlite.close()
    }
  })

  test('escapes Discord formatting in player names', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db)
      await db.insert(players).values({ id: '100020000000000006', displayName: '*Star_Player*', createdAt: 1 })
      await seedMatch(db, 'duel-star', '1v1', Date.UTC(2026, 0, 1), [
        row('100020000000000006', 0, 1, 'rome-trajan'),
        row(RIVAL_ID, 1, 2, 'russia-peter'),
      ])

      const embed = (
        await headToHeadEmbed(db, {
          playerId: '100020000000000006',
          withIds: [],
          againstIds: [RIVAL_ID],
          mode: 'all',
          season: 'current',
        })
      ).toJSON()

      expect(embed.title).toBe('\\*Star\\_Player\\* vs Rival')
      expect(field(embed, "\\*Star\\_Player\\*'s Leaders")).toBeDefined()
    } finally {
      sqlite.close()
    }
  })

  test('says when no matches are found', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedPlayers(db)
      await seedDuel(db, 'duel-1', Date.UTC(2026, 0, 1), 1, 'rome-trajan')
      const options = { playerId: HERO_ID, withIds: [], againstIds: [OTHER_ID], season: 'current' as const }

      const plain = (await headToHeadEmbed(db, { ...options, mode: 'all' })).toJSON()
      const filtered = (await headToHeadEmbed(db, { ...options, mode: '1v1' })).toJSON()
      const leader = (await headToHeadEmbed(db, { ...options, mode: 'all', leaderId: 'rome-trajan' })).toJSON()

      expect(plain.title).toBe('Hero vs Other')
      expect(plain.description).toBe('No matches found between these players.')
      expect(plain.fields ?? []).toHaveLength(0)
      expect(filtered.description).toBe('No matches found between these players with these filters.')
      expect(leader.description).toBe('No matches found between these players with these filters.')
    } finally {
      sqlite.close()
    }
  })
})

function field(embed: { fields?: Array<{ name: string; value: string }> }, name: string): string | undefined {
  return embed.fields?.find(entry => entry.name === name)?.value
}

async function seedPlayers(db: TestDb): Promise<void> {
  await db.insert(players).values([
    { id: HERO_ID, displayName: 'Hero', createdAt: 1 },
    { id: MATE_ID, displayName: 'Mate', createdAt: 1 },
    { id: RIVAL_ID, displayName: 'Rival', createdAt: 1 },
    { id: OTHER_ID, displayName: 'Other', createdAt: 1 },
    { id: EXTRA_ID, displayName: 'Extra', createdAt: 1 },
  ])
}

async function seedDuel(db: TestDb, id: string, completedAt: number, heroPlacement: number, heroLeader: string) {
  await seedMatch(db, id, '1v1', completedAt, [
    row(HERO_ID, 0, heroPlacement, heroLeader),
    row(RIVAL_ID, 1, heroPlacement === 1 ? 2 : 1, 'russia-peter'),
  ])
}

async function seedMatch(
  db: TestDb,
  id: string,
  gameMode: string,
  completedAt: number,
  participants: Array<typeof matchParticipants.$inferInsert>,
): Promise<void> {
  await db.insert(matches).values({
    id,
    gameMode,
    status: 'completed',
    isOld: false,
    seasonId: null,
    draftData: JSON.stringify({ state: { bans: [] } }),
    createdAt: completedAt - 1,
    completedAt,
  })
  await db.insert(matchParticipants).values(participants.map(entry => ({ ...entry, matchId: id })))
}

function row(
  playerId: string,
  team: number | null,
  placement: number,
  civId: string,
): typeof matchParticipants.$inferInsert {
  return { matchId: '', playerId, team, placement, civId }
}
