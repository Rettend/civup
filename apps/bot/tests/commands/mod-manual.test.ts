import { expect, test } from 'bun:test'
import { matchCivStatContributions, matches } from '@civup/db'
import { betaLeaderDataVersionLabel, GAME_MODE_CHOICES, getLeaders, hasBetaLeaderData } from '@civup/game'
import { command_mod } from '../../src/commands/mod.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { insertRunningRpSeason } from '../helpers/ranked-season.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

test('/mod match manual lists standard modes first and keeps all 12 player and leader pairs', () => {
  const command = JSON.parse(JSON.stringify(command_mod.command))
  const match = command.options.find((group: { name: string }) => group.name === 'match')
  const manual = match.options.find((sub: { name: string }) => sub.name === 'manual')
  const standard = [...GAME_MODE_CHOICES, { name: 'FFA Classic', value: 'ffa-classic' }]
  const beta = standard.map(({ name, value }) => ({ name: `${name} (Beta)`, value: `${value}-beta` }))
  expect(manual.options).toHaveLength(25)
  expect(manual.options[0].choices).toEqual(hasBetaLeaderData ? [...standard, ...beta] : standard)
})

for (const [mode, count, source, permanentAlly] of [
  ['1v1', 2, 'live', false],
  ['1v1-beta', 2, 'beta', false],
  ['ffa-beta', 8, 'beta', true],
  ['ffa-classic-beta', 8, 'beta', false],
] as const) {
  const skip = source === 'beta' && !hasBetaLeaderData
  test.skipIf(skip)(`/mod match manual records ${mode} with shared leaders`, async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await insertRunningRpSeason(db)
      const vars: Record<string, string> = { mode }
      const betaIds = new Set(getLeaders('beta').map(leader => leader.id))
      const leaders = getLeaders('live').filter(leader => !hasBetaLeaderData || betaIds.has(leader.id))
      for (let i = 0; i < count; i++) {
        vars[`player_${i + 1}`] = `player-${i}`
        vars[`leader_${i + 1}`] = leaders[i]!.id
      }

      const tasks: Promise<unknown>[] = []
      const context = {
        env: { DB: createSqliteD1Database(sqlite), KV: createTestKv() },
        sub: { string: 'match manual' },
        var: vars,
        interaction: {
          guild_id: 'guild-1',
          member: { user: { id: 'moderator' }, roles: [], permissions: '8' },
        },
        executionCtx: { waitUntil: (task: Promise<unknown>) => tasks.push(task) },
        followup: async () => {},
        flags: () => ({ resDefer: (callback: (c: unknown) => Promise<void>) => callback(context) }),
      }
      await command_mod.handler(context as unknown as Parameters<typeof command_mod.handler>[0])
      await Promise.all(tasks)

      const [match] = await db.select().from(matches)
      const draft = JSON.parse(match!.draftData!)
      expect(draft).toMatchObject({ manualReport: true, permanentAlly, leaderDataVersion: source })
      const [row] = await db.select().from(matchCivStatContributions)
      expect(row).toMatchObject({ matchId: match!.id, source })
      const version = source === 'beta' ? betaLeaderDataVersionLabel : undefined
      expect(draft.bbgBetaVersion).toBe(version)
      expect(JSON.parse(row!.contributionsJson).bbgBetaVersion).toBe(version)
    } finally {
      sqlite.close()
    }
  })
}
