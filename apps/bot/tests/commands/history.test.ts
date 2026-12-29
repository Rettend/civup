import { describe, expect, test } from 'bun:test'
import { matches, matchParticipants, playerRatingEvents, players, seasons } from '@civup/db'
import {
  buildPlayerHistoryCommandPayload,
  parsePlayerHistoryPaginationArgs,
  playerHistoryPaginationArgs,
} from '../../src/commands/history.ts'
import { component_pagination } from '../../src/commands/pagination.ts'
import { playerCardEmbed } from '../../src/embeds/player-card.ts'
import { PLAYER_HISTORY_PAGE_SIZE } from '../../src/embeds/player-history.ts'
import { paginationComponents, parsePaginationCustomId } from '../../src/services/response/pagination.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

describe('history command payload', () => {
  test.each([
    { gameMode: '1v1', before: 750.49, after: 750.51, expected: '` +1` 📈 `( 751)`' },
    { gameMode: '3v3', before: 750.49, after: 750.51, expected: '` +1` 📈 `( 751)`' },
    { gameMode: '1v1', before: 750.51, after: 750.49, expected: '` -1` 📉 `( 750)`' },
    { gameMode: '3v3', before: 750.51, after: 750.49, expected: '` -1` 📉 `( 750)`' },
    { gameMode: '1v1', before: 750.49, after: 750.48, expected: '` +0` 📈 `( 750)`' },
    { gameMode: '3v3', before: 750.49, after: 750.48, expected: '` +0` 📈 `( 750)`' },
  ])('uses public event ratings with stats rounding for $gameMode: $before → $after', async row => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedRatedHistory(db, {
        gameMode: row.gameMode,
        event: { publicRatingBefore: row.before, publicRatingAfter: row.after },
      })

      const history = firstEmbedJson(await buildPlayerHistoryCommandPayload(db, 'p1', 'all'))
      const stats = (await playerCardEmbed(db, 'p1')).toJSON()
      const recent = stats.fields?.find(field => field.name === 'Recent Matches')

      expect(history.fields?.[0]?.name).toContain(row.expected)
      expect(recent?.value).toContain(row.expected)
      expect(history.fields?.[0]?.name).not.toContain('(1108)')
      expect(history.fields?.[0]?.name).not.toContain('(1036)')
    } finally {
      sqlite.close()
    }
  })

  test.each([
    { label: 'missing public before', event: { publicRatingBefore: null }, publicReadsEnabled: true },
    { label: 'missing public after', event: { publicRatingAfter: null }, publicReadsEnabled: true },
    { label: 'missing event', event: null, publicReadsEnabled: true },
    { label: 'disabled public reads', event: {}, publicReadsEnabled: false },
  ])('does not substitute hidden ratings for $label', async row => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedRatedHistory(db, row)

      const history = firstEmbedJson(await buildPlayerHistoryCommandPayload(db, 'p1', 'all'))

      expect(history.fields?.[0]?.name).toBe('`#1 ` `Rating pending` - 1v1 - `2026-01-01`')
    } finally {
      sqlite.close()
    }
  })

  test.each([
    { label: 'event snapshots', event: {}, expected: '`+72` 📈 `(1108)`' },
    { label: 'participant fallback', event: null, expected: '`+36` 📈 `(1036)`' },
  ])('keeps legacy season ratings from $label', async row => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedRatedHistory(db, { ratingSystem: 'legacy', event: row.event })

      const history = firstEmbedJson(await buildPlayerHistoryCommandPayload(db, 'p1', 'all'))

      expect(history.fields?.[0]?.name).toContain(row.expected)
      expect(history.fields?.[0]?.name).not.toContain('Rating pending')
      expect(history.fields?.[0]?.name).not.toContain('( 751)')
    } finally {
      sqlite.close()
    }
  })

  test('history pagination component keeps public ratings on the next page', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedRatedHistory(db, { matchCount: 11 })
      const firstPage = await buildPlayerHistoryCommandPayload(db, 'p1', '1v1')
      const controls = firstPage.components as Array<{ components: Array<{ custom_id: string }> }>
      const customId = controls[0]?.components[2]?.custom_id
      expect(parsePaginationCustomId(customId)).toEqual({
        namespace: 'history',
        pageIndex: 1,
        args: ['p1', '1v1'],
      })
      let updated = false
      const context = {
        env: { DB: createSqliteD1Database(sqlite) },
        var: { custom_id: customId },
        update() {
          updated = true
          return { res: (payload: unknown) => Response.json(payload) }
        },
      }

      const response = await component_pagination.handler(
        context as unknown as Parameters<typeof component_pagination.handler>[0],
      )
      const payload = (await response.json()) as {
        embeds: Array<{ fields: Array<{ name: string }>; footer: { text: string } }>
      }

      expect(updated).toBe(true)
      expect(payload.embeds[0]?.fields).toHaveLength(1)
      expect(payload.embeds[0]?.fields[0]?.name).toBe('`#1 ` ` +1` 📈 `( 751)` - 1v1 - `2026-01-01`')
      expect(payload.embeds[0]?.footer.text).toBe('Target - Page 2/2 - 11-11 of 11')
    } finally {
      sqlite.close()
    }
  })

  test('formats player history with opponents and ffa leader only', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      await seedPlayers()
      await seedMatch({
        id: 'team-match',
        gameMode: '2v2',
        completedAt: Date.UTC(2026, 0, 3),
        participants: [
          participant('p1', 1, 'rome-trajan', 2),
          participant('p4', 1, 'japan-hojo-tokimune', 2),
          participant('p2', 2, 'russia-peter', 1),
          participant('p3', 2, 'america-abraham-lincoln', 1),
        ],
      })
      await seedMatch({
        id: 'duel-match',
        gameMode: '1v1',
        completedAt: Date.UTC(2026, 0, 2),
        participants: [participant('p1', 1, 'japan-hojo-tokimune', 1), participant('p2', 2, 'russia-peter', 2)],
      })
      await seedMatch({
        id: 'ffa-match',
        gameMode: 'ffa',
        completedAt: Date.UTC(2026, 0, 1),
        participants: [participant('p1', null, 'babylon-hammurabi', 4), participant('p5', null, 'russia-peter', 1)],
      })

      const payload = await buildPlayerHistoryCommandPayload(db, 'p1', 'all')
      const embed = firstEmbedJson(payload)

      expect(embed.title).toBe('Match History')
      expect(embed.footer?.text).toBe('Target - Page 1/1 - 1-3 of 3')
      expect(embed.footer?.icon_url).toBe('https://avatar.test/target.png')
      expect(embed.fields).toHaveLength(3)
      expect(embed.fields?.[0]?.name).toContain('2v2 - `2026-01-03`')
      expect(embed.fields?.[0]?.value).not.toContain('Team 0')
      expect(embed.fields?.[0]?.value).not.toContain('Team 1')
      expect(embed.fields?.[0]?.value).not.toContain('Team 2')
      expect(fieldLine(embed.fields?.[0]?.value, 0)).toStartWith(`${LEADING_INDENT_GUARD}${INDENT}`)
      expect(fieldLine(embed.fields?.[0]?.value, 0)).toContain('<:leader:1470104020193382522> **Target**')
      expect(fieldLine(embed.fields?.[0]?.value, 0)).toContain('<:leader:1470104043702583531> Opponent One')
      expect(fieldLine(embed.fields?.[0]?.value, 1)).toStartWith(`${LEADING_INDENT_GUARD}${INDENT}`)
      expect(fieldLine(embed.fields?.[0]?.value, 1)).toContain('<:leader:1470102755308863632> Team Mate')
      expect(fieldLine(embed.fields?.[0]?.value, 1)).toContain('<:leader:1470101227898540193> Opponent Two')
      expect(embed.fields?.[1]?.name).toContain('1v1 - `2026-01-02`')
      expect(embed.fields?.[1]?.value).not.toContain('Team')
      expect(fieldLine(embed.fields?.[1]?.value, 0)).toStartWith(`${LEADING_INDENT_GUARD}${INDENT}`)
      expect(fieldLine(embed.fields?.[1]?.value, 0)).toContain('<:leader:1470102755308863632> **Target**')
      expect(fieldLine(embed.fields?.[1]?.value, 0)).toContain('<:leader:1470104043702583531> Opponent One')
      expect(embed.fields?.[2]?.name).toContain('FFA - `2026-01-01`')
      expect(fieldLine(embed.fields?.[2]?.value, 0)).toStartWith(`${LEADING_INDENT_GUARD}${INDENT}`)
      expect(embed.fields?.[2]?.value).toContain(
        `${LEADING_INDENT_GUARD}${INDENT}\`#1 \` <:leader:1470104043702583531> Ffa Opponent`,
      )
      expect(embed.fields?.[2]?.value).toContain(`${INDENT}\`#4 \` <:leader:1470101497164337318> **Target**`)
      expect(JSON.stringify(embed.fields)).not.toContain('You')
      expect(JSON.stringify(embed.fields)).not.toContain('<@p2>')
      expect(JSON.stringify(embed.fields)).not.toContain('Trajan')
      expect(JSON.stringify(embed.fields)).not.toContain('Hammurabi')
      expect(JSON.stringify(embed.fields)).toContain('**Target**')
      expect(JSON.stringify(embed.fields)).not.toContain('**Opponent')
    } finally {
      sqlite.close()
    }

    async function seedPlayers(): Promise<void> {
      await db.insert(players).values([
        { id: 'p1', displayName: 'Target', avatarUrl: 'https://avatar.test/target.png', createdAt: 1 },
        { id: 'p2', displayName: 'Opponent One', avatarUrl: null, createdAt: 1 },
        { id: 'p3', displayName: 'Opponent Two', avatarUrl: null, createdAt: 1 },
        { id: 'p4', displayName: 'Team Mate', avatarUrl: null, createdAt: 1 },
        { id: 'p5', displayName: 'Ffa Opponent', avatarUrl: null, createdAt: 1 },
      ])
    }

    async function seedMatch(input: {
      id: string
      gameMode: string
      completedAt: number
      participants: Array<typeof matchParticipants.$inferInsert>
    }): Promise<void> {
      await db.insert(matches).values({
        id: input.id,
        gameMode: input.gameMode,
        status: 'completed',
        isOld: false,
        seasonId: null,
        draftData: JSON.stringify({ state: { bans: [] } }),
        createdAt: input.completedAt - 1,
        completedAt: input.completedAt,
      })
      await db.insert(matchParticipants).values(input.participants.map(row => ({ ...row, matchId: input.id })))
    }
  })

  test('formats CivBlitz history with unranked result markers', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      await db.insert(players).values([
        { id: 'p1', displayName: 'Target', avatarUrl: null, createdAt: 1 },
        { id: 'p2', displayName: 'Opponent', avatarUrl: null, createdAt: 1 },
      ])
      await db.insert(matches).values([
        {
          id: 'civblitz-history-win',
          gameMode: '1v1',
          status: 'completed',
          isOld: false,
          seasonId: null,
          draftData: JSON.stringify({ civBlitz: true }),
          createdAt: Date.UTC(2026, 0, 1) - 1,
          completedAt: Date.UTC(2026, 0, 1),
        },
        {
          id: 'civblitz-history-loss',
          gameMode: '1v1',
          status: 'completed',
          isOld: false,
          seasonId: null,
          draftData: JSON.stringify({ civBlitz: true }),
          createdAt: Date.UTC(2026, 0, 2) - 1,
          completedAt: Date.UTC(2026, 0, 2),
        },
      ])
      await db
        .insert(matchParticipants)
        .values([
          participant('p1', 0, 'japan-hojo-tokimune', 1, 'civblitz-history-win'),
          participant('p2', 1, 'russia-peter', 2, 'civblitz-history-win'),
          participant('p1', 0, 'russia-peter', 2, 'civblitz-history-loss'),
          participant('p2', 1, 'japan-hojo-tokimune', 1, 'civblitz-history-loss'),
        ])

      const payload = await buildPlayerHistoryCommandPayload(db, 'p1', 'all')
      const embed = firstEmbedJson(payload)

      expect(embed.fields?.[0]?.name).toContain('`  -` 📉')
      expect(embed.fields?.[1]?.name).toContain('`  +` 📈')
      expect(JSON.stringify(embed.fields)).not.toContain('❔ `(   ?)`')
    } finally {
      sqlite.close()
    }
  })

  test('paginates history at ten matches per page', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      await db.insert(players).values([
        { id: 'p1', displayName: 'Target', avatarUrl: null, createdAt: 1 },
        { id: 'p2', displayName: 'Opponent', avatarUrl: null, createdAt: 1 },
      ])
      for (let index = 0; index < 11; index += 1) {
        await seedDuel(`match-${index}`, Date.UTC(2026, 0, index + 1))
      }

      const firstPage = await buildPlayerHistoryCommandPayload(db, 'p1', 'all')
      const firstEmbed = firstEmbedJson(firstPage)
      const controls = firstPage.components as Array<{
        components: Array<{ label: string; custom_id: string; disabled?: boolean }>
      }>

      expect(firstEmbed.fields).toHaveLength(PLAYER_HISTORY_PAGE_SIZE)
      expect(firstEmbed.footer?.text).toBe('Target - Page 1/2 - 1-10 of 11')
      expect(controls[0]?.components[2]?.custom_id).toBe('pagination;history:1:next:p1:all')
      expect(parsePaginationCustomId(controls[0]?.components[2]?.custom_id)).toEqual({
        namespace: 'history',
        pageIndex: 1,
        args: ['p1', 'all'],
      })

      const lastPage = await buildPlayerHistoryCommandPayload(db, 'p1', 'all', { pageIndex: 99 })
      const lastEmbed = firstEmbedJson(lastPage)

      expect(lastEmbed.fields).toHaveLength(1)
      expect(lastEmbed.footer?.text).toBe('Target - Page 2/2 - 11-11 of 11')
    } finally {
      sqlite.close()
    }

    async function seedDuel(matchId: string, completedAt: number): Promise<void> {
      await db.insert(matches).values({
        id: matchId,
        gameMode: '1v1',
        status: 'completed',
        isOld: false,
        seasonId: null,
        draftData: JSON.stringify({ state: { bans: [] } }),
        createdAt: completedAt - 1,
        completedAt,
      })
      await db
        .insert(matchParticipants)
        .values([participant('p1', 1, 'rome-trajan', 1, matchId), participant('p2', 2, 'russia-peter', 2, matchId)])
    }
  })

  test('uses rendered row cost for team pagination', async () => {
    const { db, sqlite } = await createTestDatabase()

    try {
      await db.insert(players).values(
        Array.from({ length: 13 }, (_, index) => ({
          id: `p${index + 1}`,
          displayName: index === 0 ? 'Target' : `Player ${index + 1}`,
          avatarUrl: null,
          createdAt: 1,
        })),
      )
      for (let index = 0; index < 8; index += 1) {
        await seedTeamMatch(`three-${index}`, '3v3', 6, Date.UTC(2026, 0, index + 1))
      }

      const firstPage = await buildPlayerHistoryCommandPayload(db, 'p1', '3v3')
      const firstEmbed = firstEmbedJson(firstPage)
      const secondPage = await buildPlayerHistoryCommandPayload(db, 'p1', '3v3', { pageIndex: 1 })
      const secondEmbed = firstEmbedJson(secondPage)

      expect(firstEmbed.fields).toHaveLength(7)
      expect(firstEmbed.footer?.text).toBe('Target - Page 1/2 - 1-7 of 8')
      expect(secondEmbed.fields).toHaveLength(1)
      expect(secondEmbed.footer?.text).toBe('Target - Page 2/2 - 8-8 of 8')
    } finally {
      sqlite.close()
    }

    async function seedTeamMatch(
      matchId: string,
      gameMode: string,
      playerCount: number,
      completedAt: number,
    ): Promise<void> {
      await db.insert(matches).values({
        id: matchId,
        gameMode,
        status: 'completed',
        isOld: false,
        seasonId: null,
        draftData: JSON.stringify({ state: { bans: [] } }),
        createdAt: completedAt - 1,
        completedAt,
      })
      const teamSize = playerCount / 2
      await db
        .insert(matchParticipants)
        .values(
          Array.from({ length: playerCount }, (_, index) =>
            participant(
              `p${index + 1}`,
              index < teamSize ? 1 : 2,
              index % 2 === 0 ? 'rome-trajan' : 'russia-peter',
              index < teamSize ? 1 : 2,
              matchId,
            ),
          ),
        )
    }
  })
})

describe('history lineup filters', () => {
  const HERO_ID = '100030000000000001'
  const MATE_ID = '100030000000000002'
  const RIVAL_ID = '100030000000000003'
  const OTHER_ID = '100030000000000004'

  test('filters by opponent and teammate and shows the record above the list', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedLineupPlayers(db)
      await seedLineupMatch(db, 'duel-win', '1v1', Date.UTC(2026, 0, 1), [
        participant(HERO_ID, 0, 'rome-trajan', 1),
        participant(RIVAL_ID, 1, 'russia-peter', 2),
      ])
      await seedLineupMatch(db, 'duel-loss', '1v1', Date.UTC(2026, 0, 2), [
        participant(HERO_ID, 0, 'rome-trajan', 2),
        participant(RIVAL_ID, 1, 'russia-peter', 1),
      ])
      await seedLineupMatch(db, 'duel-other', '1v1', Date.UTC(2026, 0, 3), [
        participant(HERO_ID, 0, 'rome-trajan', 1),
        participant(OTHER_ID, 1, 'russia-peter', 2),
      ])
      await seedLineupMatch(db, 'team-match', '2v2', Date.UTC(2026, 0, 4), [
        participant(HERO_ID, 0, 'rome-trajan', 1),
        participant(MATE_ID, 0, 'babylon-hammurabi', 1),
        participant(RIVAL_ID, 1, 'russia-peter', 2),
        participant(OTHER_ID, 1, 'macedon-alexander', 2),
      ])

      const against = firstEmbedJson(
        await buildPlayerHistoryCommandPayload(db, HERO_ID, 'all', { opponentId: RIVAL_ID }),
      )
      expect(against.description).toBe('Against Rival: 2 W, 1 L')
      expect(against.fields?.map(entry => entry.name.slice(-12))).toEqual([
        '`2026-01-04`',
        '`2026-01-02`',
        '`2026-01-01`',
      ])

      const duel = firstEmbedJson(await buildPlayerHistoryCommandPayload(db, HERO_ID, '1v1', { opponentId: RIVAL_ID }))
      expect(duel.description).toBe('Against Rival in 1v1: 1 W, 1 L')

      const both = firstEmbedJson(
        await buildPlayerHistoryCommandPayload(db, HERO_ID, 'all', { teammateId: MATE_ID, opponentId: OTHER_ID }),
      )
      expect(both.description).toBe('With Mate against Other: 1 W, 0 L')
      expect(both.fields).toHaveLength(1)

      const withRival = firstEmbedJson(
        await buildPlayerHistoryCommandPayload(db, HERO_ID, 'all', { teammateId: RIVAL_ID }),
      )
      expect(withRival.description).toBe('No matches found between these players.')
      expect(withRival.fields ?? []).toHaveLength(0)

      const filtered = firstEmbedJson(
        await buildPlayerHistoryCommandPayload(db, HERO_ID, 'ffa', { opponentId: RIVAL_ID }),
      )
      expect(filtered.description).toBe('No matches found between these players with these filters.')
    } finally {
      sqlite.close()
    }
  })

  test('pagination keeps the opponent and season filters on the next page', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await seedLineupPlayers(db)
      for (let index = 0; index < 12; index += 1) {
        await seedLineupMatch(db, `rival-${index}`, '1v1', Date.UTC(2026, 0, index + 1), [
          participant(HERO_ID, 0, 'rome-trajan', index === 0 ? 2 : 1),
          participant(RIVAL_ID, 1, 'russia-peter', index === 0 ? 1 : 2),
        ])
        await seedLineupMatch(db, `other-${index}`, '1v1', Date.UTC(2026, 1, index + 1), [
          participant(HERO_ID, 0, 'rome-trajan', 1),
          participant(OTHER_ID, 1, 'russia-peter', 2),
        ])
      }

      const firstPage = await buildPlayerHistoryCommandPayload(db, HERO_ID, 'all', {
        season: 'all',
        opponentId: RIVAL_ID,
      })
      expect(firstEmbedJson(firstPage).title).toBe('Match History - All time')
      expect(firstEmbedJson(firstPage).footer?.text).toBe('Hero - Page 1/2 - 1-10 of 12')
      const controls = firstPage.components as Array<{ components: Array<{ custom_id: string }> }>
      const customId = controls[0]?.components[2]?.custom_id
      const request = parsePaginationCustomId(customId)
      expect(request?.pageIndex).toBe(1)
      expect(parsePlayerHistoryPaginationArgs(request?.args ?? [])).toEqual({
        playerId: HERO_ID,
        mode: 'all',
        season: 'all',
        teammateId: undefined,
        opponentId: RIVAL_ID,
      })

      const context = {
        env: { DB: createSqliteD1Database(sqlite) },
        var: { custom_id: customId },
        update: () => ({ res: (payload: unknown) => Response.json(payload) }),
      }
      const response = await component_pagination.handler(
        context as unknown as Parameters<typeof component_pagination.handler>[0],
      )
      const payload = (await response.json()) as {
        embeds: Array<{ description?: string; footer: { text: string } }>
      }
      expect(payload.embeds[0]?.description).toBe('Against Rival: 11 W, 1 L')
      expect(payload.embeds[0]?.footer.text).toBe('Hero - Page 2/2 - 11-12 of 12')
    } finally {
      sqlite.close()
    }
  })

  test('keeps the longest pagination custom ID within Discord limits', () => {
    const longestId = '99999999999999999999'
    const args = playerHistoryPaginationArgs({
      playerId: longestId,
      mode: 'ffa',
      season: 9999,
      teammateId: '99999999999999999998',
      opponentId: '99999999999999999997',
    })
    const pageCount = 100_000
    const customIds = paginationComponents({
      namespace: 'history',
      pageIndex: pageCount - 2,
      pageCount,
      args,
    }).flatMap(row => row.components.map(button => button.custom_id))

    expect(customIds).toHaveLength(4)
    for (const customId of customIds) expect(customId.length).toBeLessThanOrEqual(100)
    expect(parsePlayerHistoryPaginationArgs(parsePaginationCustomId(customIds[3])?.args ?? [])).toEqual({
      playerId: longestId,
      mode: 'ffa',
      season: 9999,
      teammateId: '99999999999999999998',
      opponentId: '99999999999999999997',
    })
    expect(parsePlayerHistoryPaginationArgs(['p1', 'all'])).toEqual({
      playerId: 'p1',
      mode: 'all',
      season: 'current',
      teammateId: undefined,
      opponentId: undefined,
    })
    expect(parsePlayerHistoryPaginationArgs(['~!!', 'all'])).toBeNull()
  })

  async function seedLineupPlayers(db: Awaited<ReturnType<typeof createTestDatabase>>['db']): Promise<void> {
    await db.insert(players).values([
      { id: HERO_ID, displayName: 'Hero', createdAt: 1 },
      { id: MATE_ID, displayName: 'Mate', createdAt: 1 },
      { id: RIVAL_ID, displayName: 'Rival', createdAt: 1 },
      { id: OTHER_ID, displayName: 'Other', createdAt: 1 },
    ])
  }

  async function seedLineupMatch(
    db: Awaited<ReturnType<typeof createTestDatabase>>['db'],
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
    await db.insert(matchParticipants).values(participants.map(row => ({ ...row, matchId: id })))
  }
})
const INDENT = '\u00A0\u00A0\u00A0'
const LEADING_INDENT_GUARD = '\u200B'

async function seedRatedHistory(
  db: Awaited<ReturnType<typeof createTestDatabase>>['db'],
  options: {
    ratingSystem?: 'legacy' | 'rp'
    publicReadsEnabled?: boolean
    gameMode?: string
    matchCount?: number
    event?: Partial<typeof playerRatingEvents.$inferInsert> | null
  } = {},
): Promise<void> {
  await db.insert(seasons).values({
    id: 'test-season',
    name: 'Season 1',
    seasonNumber: 1,
    startsAt: 1,
    active: true,
    ratingSystem: options.ratingSystem ?? 'rp',
    publicReadsEnabled: options.publicReadsEnabled ?? true,
    isolatedRatingsEnabled: true,
  })
  await db.insert(players).values([
    { id: 'p1', displayName: 'Target', createdAt: 1 },
    { id: 'p2', displayName: 'Opponent', createdAt: 1 },
  ])
  const gameMode = options.gameMode ?? '1v1'
  for (let index = 0; index < (options.matchCount ?? 1); index += 1) {
    const matchId = `rated-match-${index}`
    const completedAt = Date.UTC(2026, 0, index + 1)
    await db.insert(matches).values({
      id: matchId,
      gameMode,
      status: 'completed',
      seasonId: 'test-season',
      createdAt: completedAt - 1,
      completedAt,
    })
    await db.insert(matchParticipants).values([
      {
        ...participant('p1', 0, 'rome-trajan', 1, matchId),
        ratingBeforeMu: 25,
        ratingBeforeSigma: 8,
        ratingAfterMu: 26,
        ratingAfterSigma: 8,
      },
      participant('p2', 1, 'russia-peter', 2, matchId),
    ])
    if (options.event !== null) {
      await db.insert(playerRatingEvents).values({
        matchId,
        playerId: 'p1',
        mode: gameMode === '1v1' ? 'duel' : 'squad',
        gameMode,
        seasonId: 'test-season',
        ratingBeforeMu: 26,
        ratingBeforeSigma: 8,
        ratingAfterMu: 28,
        ratingAfterSigma: 8,
        publicRatingBefore: 750.49,
        publicRatingAfter: 750.51,
        matchCreatedAt: completedAt - 1,
        matchCompletedAt: completedAt,
        ...options.event,
      })
    }
  }
}

function participant(
  playerId: string,
  team: number | null,
  civId: string,
  placement: number,
  matchId = '',
): typeof matchParticipants.$inferInsert {
  return {
    matchId,
    playerId,
    team,
    civId,
    placement,
    ratingBeforeMu: null,
    ratingBeforeSigma: null,
    ratingAfterMu: null,
    ratingAfterSigma: null,
  }
}

function firstEmbedJson(payload: { embeds?: unknown[] }): {
  title?: string
  description?: string
  footer?: { text?: string; icon_url?: string }
  fields?: Array<{ name: string; value: string; inline?: boolean }>
} {
  const embed = payload.embeds?.[0] as
    | {
        toJSON?: () => {
          title?: string
          description?: string
          footer?: { text?: string; icon_url?: string }
          fields?: Array<{ name: string; value: string; inline?: boolean }>
        }
      }
    | undefined
  return embed?.toJSON?.() ?? {}
}

function fieldLine(value: string | undefined, index: number): string {
  return value?.split('\n')[index] ?? ''
}
