import type { Env } from '../../src/env.ts'
import type { Database } from 'bun:sqlite'
import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import { botCronSchedules } from '../../../../config/cloudflare-targets.ts'
import * as cron from '../../src/cron/cleanup.ts'
import { endRankedSeason } from '../../src/services/season/lifecycle.ts'
import { SEASON_REPORTING_WINDOW_MS } from '../../src/services/season/policy.ts'
import { factory } from '../../src/setup.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createRankedSeasonFixture } from '../helpers/ranked-season.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const databases: Database[] = []

afterEach(() => {
  for (const database of databases.splice(0)) database.close()
})

async function createHarness(options: { cleanupFails?: boolean; rolesFail?: boolean; sqlite?: Database } = {}) {
  const sqlite = options.sqlite ?? (await createTestDatabase()).sqlite
  databases.push(sqlite)
  const db = createSqliteD1Database(sqlite)
  const queries: string[] = []
  const paths: string[] = []
  const prepare = db.prepare.bind(db)
  db.prepare = query => {
    queries.push(query)
    if (options.cleanupFails) throw new Error('Cleanup unavailable')
    return prepare(query)
  }
  const namespace = {
    idFromName(name: string) {
      expect(name).toBe('global')
      return name
    },
    get() {
      return {
        async fetch(request: Request) {
          expect(request.method).toBe('POST')
          paths.push(new URL(request.url).pathname)
          if (options.rolesFail) return new Response('Maintenance unavailable', { status: 503 })
          if (new URL(request.url).pathname === '/leaderboards/refresh') return Response.json({ refreshed: false })
          if (new URL(request.url).pathname === '/player-summaries/drain')
            return Response.json({ processed: 0, more: false })
          return Response.json({
            action: 'hourly',
            guilds: 0,
            qualifiedPlayers: 0,
            attemptedDiscordChanges: 0,
            appliedDiscordChanges: 0,
            pendingDiscordChanges: 0,
            oldestPendingAt: null,
            pendingDivisionCalculations: 0,
            pendingDivisionProjections: 0,
            blockedGuilds: [],
            elapsedMs: 0,
          })
        },
      }
    },
  } as unknown as DurableObjectNamespace
  const env = {
    DB: db,
    KV: createTestKv(),
    MaintenanceDO: namespace,
    DISCORD_TOKEN: 'test-token',
  } as Env['Bindings']
  // Use the same export enumeration and loader as the worker, not a direct handler call.
  const app = factory.discord().loader(Object.values(cron))
  return {
    sqlite,
    paths,
    queries,
    run: (hour: number, schedule = '0 * * * *') =>
      app.scheduled(
        {
          cron: schedule,
          scheduledTime: Date.UTC(2026, 6, 16, hour),
          type: 'scheduled',
          noRetry() {},
        },
        env,
      ),
  }
}

describe('hourly maintenance cron', () => {
  test('the existing 15-minute cron resolves at most four expiry batches and preserves history', async () => {
    const harness = await createHarness()
    const id = '100000000000000001'
    harness.sqlite.run("INSERT INTO players(id,display_name,created_at) VALUES (?,'Player',0)", [id])
    const insert = harness.sqlite.prepare(
      "INSERT INTO social_inbox(id,recipient_id,event,dedupe_key,payload_json,action_id,expires_at,created_at) VALUES (?,?,'reminder',?,'{}','action',0,0)",
    )
    harness.sqlite.transaction(() => {
      for (let index = 0; index < 2007; index++) insert.run(`expired-${index}`, id, `expired:${index}`)
    })()
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await harness.run(1, '*/15 * * * *')
      expect(
        harness.sqlite.query('SELECT count(*) AS count FROM social_inbox WHERE resolved_at IS NULL').get(),
      ).toEqual({ count: 7 })
      expect(harness.queries.filter(query => query.startsWith('UPDATE social_inbox SET resolved_at='))).toHaveLength(4)
      await harness.run(2, '*/15 * * * *')
      expect(
        harness.sqlite.query('SELECT count(*) AS count FROM social_inbox WHERE resolved_at IS NULL').get(),
      ).toEqual({ count: 0 })
      expect(harness.sqlite.query('SELECT count(*) AS count FROM social_inbox').get()).toEqual({ count: 2007 })
      expect(errors).not.toHaveBeenCalled()
    } finally {
      errors.mockRestore()
    }
  })
  test('registers one handler per schedule', () => {
    expect(
      Object.values(cron)
        .map(handler => handler.cron)
        .sort(),
    ).toEqual([...botCronSchedules].sort())
    expect(botCronSchedules).toEqual(['0 * * * *', '*/15 * * * *', '*/5 * * * *'])
  })

  test('runs cleanup and requests hourly ranked roles at every hour, including midnight', async () => {
    const harness = await createHarness()
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (let hour = 0; hour < 24; hour++) await harness.run(hour)
      expect(harness.paths).toEqual(Array.from({ length: 24 }, () => '/ranked-roles/hourly'))
      expect(
        harness.queries.filter(query => query.startsWith('select "id", "game_mode", "draft_data" from "matches"')),
      ).toHaveLength(24)
      expect(errors).not.toHaveBeenCalled()
    } finally {
      errors.mockRestore()
    }
  })

  test('cleanup failure does not prevent hourly ranked role maintenance', async () => {
    const harness = await createHarness({ cleanupFails: true })
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await harness.run(5)
      expect(harness.paths).toEqual(['/ranked-roles/hourly'])
      expect(errors.mock.calls.some(([message]) => message === '[cron] Failed to clean up inactive sessions:')).toBe(
        true,
      )
    } finally {
      errors.mockRestore()
    }
  })

  test('ranked role failure does not prevent cleanup from finishing', async () => {
    const harness = await createHarness({ rolesFail: true })
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await harness.run(23)
      expect(
        harness.queries.some(query => query.startsWith('select "id", "game_mode", "draft_data" from "matches"')),
      ).toBe(true)
      expect(errors.mock.calls.some(([message]) => message === '[cron] Failed to update queued ranked roles:')).toBe(
        true,
      )
    } finally {
      errors.mockRestore()
    }
  })

  test('a finished ranked season is finalized by the hourly check only after its reporting window closes, and only once', async () => {
    const fixture = await createRankedSeasonFixture()
    await fixture.reportGame('m0', 'p0', 'p1', 2000, 2500)
    const endedAt = 5000
    const deadline = endedAt + SEASON_REPORTING_WINDOW_MS
    await endRankedSeason(fixture.db, { now: endedAt })
    const harness = await createHarness({ sqlite: fixture.sqlite })
    const clock = spyOn(Date, 'now')
    const finalizedAt = () =>
      (harness.sqlite.query("SELECT finalized_at AS at FROM seasons WHERE id = 's2'").get() as { at: number | null }).at
    const snapshots = () =>
      (harness.sqlite.query('SELECT count(*) AS n FROM season_standing_snapshots').get() as { n: number }).n
    try {
      clock.mockReturnValue(deadline - 1)
      await harness.run(1)
      expect(finalizedAt()).toBeNull()
      expect(snapshots()).toBe(0)

      clock.mockReturnValue(deadline)
      await harness.run(2)
      expect(finalizedAt()).toBe(deadline)
      expect(snapshots()).toBe(1)

      // Later runs leave the finished season exactly as it was.
      clock.mockReturnValue(deadline + 3_600_000)
      await harness.run(3)
      expect(finalizedAt()).toBe(deadline)
      expect(snapshots()).toBe(1)
      expect(
        (
          harness.sqlite.query("SELECT count(*) AS n FROM season_peak_mode_ranks WHERE season_id = 's2'").get() as {
            n: number
          }
        ).n,
      ).toBeGreaterThan(0)
    } finally {
      clock.mockRestore()
    }
  })
})
