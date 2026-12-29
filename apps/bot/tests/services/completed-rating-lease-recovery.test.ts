import { describe, expect, spyOn, test } from 'bun:test'
import { createDb, divisionRankPolicies, divisionRankStates } from '@civup/db'
import { OVERALL_RANK_POLICY_VERSION, resolveOverallRank } from '@civup/rating'
import { getDivisionRankPolicy, maintainDivisionRanks } from '../../src/services/ranked/division-rank-runtime.ts'
import { recoverCompletedRatingMutationLeases } from '../../src/services/season/recover-completed-rating-leases.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const now = 12_000_000

async function setup() {
  const { sqlite } = await createTestDatabase()
  const binding = createSqliteD1Database(sqlite)
  const db = createDb(binding)
  sqlite.exec(`INSERT INTO seasons(id,season_number,name,starts_at) VALUES('season',1,'Season 1',0);
    INSERT INTO players(id,display_name,created_at) VALUES('a','Player A',0),('b','Player B',0);`)
  const add = (id: string) => {
    sqlite
      .query(`INSERT INTO matches(id,game_mode,status,season_id,created_at,completed_at)
      VALUES(?,'1v1','completed','season',100,1000)`)
      .run(id)
    const { sequence } = sqlite
      .query(`INSERT INTO season_match_reports(match_id,season_id,accepted_at)
      VALUES(?,'season',1000) RETURNING sequence`)
      .get(id) as { sequence: number }
    sqlite
      .query(`INSERT INTO session_directory(session_id,match_id,phase,mode,channel_id,host_id,message_id,
      version,roster_json,config_json,created_at,updated_at,last_activity_at,closed_at)
      VALUES(?,?,'reported','1v1','channel','a','message',1,'{}','{}',100,1000,1000,1000)`)
      .run(id, id)
    for (const [index, player] of ['a', 'b'].entries()) {
      const after = index === 0 ? 28 : 22
      sqlite
        .query(`INSERT INTO match_participants(match_id,player_id,placement,rating_before_mu,
        rating_before_sigma,rating_after_mu,rating_after_sigma) VALUES(?,?,?,25,8.33,?,8)`)
        .run(id, player, index + 1, after)
      for (const mode of ['duel', 'global']) {
        sqlite
          .query(`INSERT INTO player_rating_events(match_id,player_id,mode,game_mode,rating_before_mu,
          rating_before_sigma,rating_after_mu,rating_after_sigma,match_created_at,match_completed_at,
          updated_at,season_id,public_sequence,public_rating_before,public_rating_after)
          VALUES(?,?,?,'1v1',25,8.33,?,8,100,1000,1000,'season',?,750,?)`)
          .run(id, player, mode, after, sequence, index === 0 ? 800 : 700)
      }
    }
    sqlite
      .query(`INSERT INTO match_civ_stat_contributions(match_id,contributions_json,updated_at)
      VALUES(?,'{}',1000)`)
      .run(id)
    sqlite
      .query(`INSERT INTO match_player_civ_stat_contributions(match_id,contributions_json,updated_at)
      VALUES(?,'{}',1000)`)
      .run(id)
    sqlite
      .query('INSERT INTO rating_mutation_leases(id,match_id,generation,created_at) VALUES(?,?,0,100)')
      .run(`lease-${id}`, id)
  }
  const remaining = () => sqlite.query('SELECT id FROM rating_mutation_leases ORDER BY id').all()
  return { sqlite, db, binding, add, remaining }
}

describe('bounded completed rating lease recovery', () => {
  test.each([false, true])(
    'division maintenance resumes only after all writer blockers are gone (unresolved=%s)',
    async unresolved => {
      const { sqlite, db, add, remaining } = await setup()
      const originalFetch = globalThis.fetch
      const info = spyOn(console, 'info').mockImplementation(() => {})
      try {
        add('complete')
        sqlite.exec("update seasons set active=1, public_reads_enabled=1, rating_system='rp' where id='season'")
        if (unresolved) sqlite.exec("insert into rating_mutation_leases values('unresolved','unfinished',0,100)")
        const roleId = '100000000000000001'
        await db.insert(divisionRankPolicies).values({
          guildId: 'guild',
          seasonId: 'season',
          version: OVERALL_RANK_POLICY_VERSION,
          phase: 'active',
          updatedAt: now,
          memberScanComplete: true,
          configJson: JSON.stringify({
            preparation: {
              sourceRoleIds: [],
              unrankedRoleId: '100000000000000002',
              roleIdsByMinimum: { 900: roleId },
            },
          }),
        })
        const result = resolveOverallRank({
          modes: [{ mode: 'duel', rating: 900, effectiveGames: 20, proof: null }],
        })
        const source = sqlite.query("select revision from division_rank_sources where player_id='a'").get() as {
          revision: number
        } | null
        await db.insert(divisionRankStates).values({
          guildId: 'guild',
          playerId: 'a',
          resultJson: JSON.stringify(result),
          sourceRevision: source?.revision ?? 0,
          desiredRoleId: roleId,
          appliedRoleId: roleId,
          pending: true,
        })
        const requests: string[] = []
        globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
          requests.push(String(url))
          if (unresolved) throw new Error('Unresolved writers must block all Discord work')
          if (String(url).includes('/members?')) return Response.json([{ user: { id: 'a' }, roles: [] }])
          return init?.method === 'PUT' ? new Response(null, { status: 204 }) : Response.json({ roles: [] })
        }) as typeof fetch
        const maintained = await maintainDivisionRanks(
          db,
          createTestKv(),
          'token',
          (await getDivisionRankPolicy(db, 'guild'))!,
          now,
        )
        expect(remaining()).toEqual(unresolved ? [{ id: 'unresolved' }] : [])
        expect(info).toHaveBeenCalledTimes(1)
        if (unresolved) {
          expect(maintained).toMatchObject({ blocked: 'rating-writers', attempted: 0, applied: 0 })
          expect(requests).toHaveLength(0)
          expect((await db.select().from(divisionRankStates))[0]?.pending).toBe(true)
        } else {
          expect(maintained).toMatchObject({ attempted: 1, applied: 1 })
          expect(requests.some(url => url.endsWith(`/roles/${roleId}`))).toBe(true)
          expect((await db.select().from(divisionRankStates))[0]?.pending).toBe(false)
        }
      } finally {
        info.mockRestore()
        globalThis.fetch = originalFetch
        sqlite.close()
      }
    },
  )

  test('clears complete old operations together without editing any result evidence', async () => {
    const fixture = await setup()
    const { sqlite, db, add, remaining } = fixture
    try {
      add('complete')
      sqlite.exec("INSERT INTO rating_mutation_leases VALUES('second','complete',0,100)")
      sqlite.exec("INSERT INTO rating_mutation_leases VALUES('other','role-work',0,100)")
      const evidence = sqlite.query('SELECT * FROM player_rating_events').all()
      expect(await recoverCompletedRatingMutationLeases(db, now)).toEqual({
        examinedMatches: 1,
        recoveredMatches: 1,
        recoveredLeases: 2,
      })
      expect(remaining()).toEqual([{ id: 'other' }])
      expect(sqlite.query('SELECT * FROM player_rating_events').all()).toEqual(evidence)
      expect(await recoverCompletedRatingMutationLeases(db, now)).toEqual({
        examinedMatches: 0,
        recoveredMatches: 0,
        recoveredLeases: 0,
      })
    } finally {
      sqlite.close()
    }
  })

  test.each([
    "DELETE FROM player_rating_events WHERE mode='global'",
    'DELETE FROM match_player_civ_stat_contributions',
    "UPDATE session_directory SET phase='active'",
    'UPDATE season_match_reports SET cancelled_at=2000',
    'UPDATE match_participants SET rating_after_mu=99',
    'UPDATE player_rating_events SET public_rating_after=NULL',
    'UPDATE rating_mutation_leases SET created_at=1001',
    "INSERT INTO rating_mutation_leases VALUES('later-correction','complete',0,1001)",
    `UPDATE rating_mutation_leases SET created_at=${now - 1}`,
    `INSERT INTO rating_mutation_leases VALUES('fresh','complete',0,${now - 1})`,
    `UPDATE session_directory SET updated_at=${now - 1}`,
    `UPDATE match_player_civ_stat_contributions SET updated_at=${now - 1}`,
  ])('retains incomplete, conflicting or recent work: %s', async mutation => {
    const { sqlite, db, add, remaining } = await setup()
    try {
      add('complete')
      sqlite.exec(mutation)
      const before = remaining()
      expect((await recoverCompletedRatingMutationLeases(db, now)).recoveredLeases).toBe(0)
      expect(remaining()).toEqual(before)
    } finally {
      sqlite.close()
    }
  })

  test('a saved result does not prove that an older retained correction finished', async () => {
    const { sqlite, db, add, remaining } = await setup()
    try {
      add('complete')
      // The correction is old, but its lease was admitted after this result.
      // Its persisted evidence may still be the previous report's evidence.
      sqlite.exec('UPDATE rating_mutation_leases SET created_at=2000')
      expect((await recoverCompletedRatingMutationLeases(db, now)).recoveredLeases).toBe(0)
      expect(remaining()).toEqual([{ id: 'lease-complete' }])
    } finally {
      sqlite.close()
    }
  })

  test.each([
    "UPDATE session_directory SET config_json='changed' WHERE match_id='complete'",
    "UPDATE rating_mutation_leases SET generation=1 WHERE match_id='complete'",
    `INSERT INTO rating_mutation_leases VALUES('racing','complete',0,${now})`,
    "DELETE FROM player_rating_events WHERE mode='global'",
    "UPDATE match_civ_stat_contributions SET contributions_json='changed'",
  ])('atomic guards reject changed evidence or a new same-match writer: %s', async mutation => {
    const { sqlite, db, binding, add, remaining } = await setup()
    const errors = spyOn(console, 'error').mockImplementation(() => {})
    try {
      add('complete')
      const batch = binding.batch.bind(binding)
      spyOn(binding, 'batch').mockImplementation(async statements => {
        sqlite.exec(mutation)
        return batch(statements)
      })
      expect((await recoverCompletedRatingMutationLeases(db, now)).recoveredLeases).toBe(0)
      expect(remaining()).toContainEqual({ id: 'lease-complete' })
    } finally {
      errors.mockRestore()
      sqlite.close()
    }
  })

  test('unrelated new work survives without invalidating a complete match', async () => {
    const { sqlite, db, binding, add, remaining } = await setup()
    try {
      add('complete')
      const batch = binding.batch.bind(binding)
      spyOn(binding, 'batch').mockImplementation(async statements => {
        sqlite.exec(`INSERT INTO rating_mutation_leases VALUES('unrelated','other',0,${now})`)
        return batch(statements)
      })
      expect((await recoverCompletedRatingMutationLeases(db, now)).recoveredLeases).toBe(1)
      expect(remaining()).toEqual([{ id: 'unrelated' }])
    } finally {
      sqlite.close()
    }
  })

  test('rotating bounded pages do not let incomplete old work starve completed peers', async () => {
    const { sqlite, db, add, remaining } = await setup()
    try {
      for (let index = 0; index < 12; index++) add(`match-${String(index).padStart(2, '0')}`)
      sqlite.exec("DELETE FROM player_rating_events WHERE match_id != 'match-11'")
      const first = await recoverCompletedRatingMutationLeases(db, now + 60_000)
      expect(first.examinedMatches).toBe(8)
      expect(first.recoveredLeases).toBe(0)
      const next = await recoverCompletedRatingMutationLeases(db, now + 120_000)
      expect(next.examinedMatches).toBeLessThanOrEqual(8)
      expect(next.recoveredLeases).toBe(1)
      expect(remaining()).toHaveLength(11)
    } finally {
      sqlite.close()
    }
  })

  test('oversized evidence remains for review instead of creating an unbounded batch', async () => {
    const { sqlite, db, add, remaining } = await setup()
    try {
      add('complete')
      sqlite.query('UPDATE session_directory SET config_json=?').run('x'.repeat(100_000))
      expect((await recoverCompletedRatingMutationLeases(db, now)).recoveredLeases).toBe(0)
      expect(remaining()).toEqual([{ id: 'lease-complete' }])
    } finally {
      sqlite.close()
    }
  })
})
