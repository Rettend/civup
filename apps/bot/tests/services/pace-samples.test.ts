import type { Env } from '../../src/env.ts'
import type { Benchmark } from '@civup/analyzer/pace/benchmarks'
import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { benchmarkLookup } from '@civup/analyzer/pace/benchmarks'
import { registerPublicStatisticsRoutes } from '../../src/routes/public-statistics.ts'
import { rebuildBenchmarks } from '../../src/services/benchmarks.ts'
import { ingestPaceSamples } from '../../src/services/pace-samples.ts'
import { createSqliteD1Database } from '../helpers/d1.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

async function fixture() {
  const { sqlite } = await createTestDatabase()
  sqlite.exec(`INSERT INTO seasons(id,season_number,name,starts_at) VALUES('s',1,'Season',1);
  INSERT INTO players(id,display_name,created_at) VALUES('one','One',0),('two','Two',0);
  INSERT INTO division_rank_policies(guild_id,season_id,version,phase,config_json,updated_at) VALUES('g','s','1','active','{}',0);
  INSERT INTO division_rank_states(guild_id,player_id,result_json) VALUES('g','one','{"band":{"tier":"tier3"}}');
  INSERT INTO matches(id,game_mode,status,created_at,season_id) VALUES('match','1v1','drafting',1,'s');
  INSERT INTO match_participants(match_id,player_id,team,civ_id) VALUES('match','one',0,'rome-trajan'),('match','two',1,'gaul-vercingetorix');
  UPDATE matches SET status='active',draft_data='{"completedAt":1}';
  UPDATE division_rank_states SET result_json='{"band":{"tier":"tier1"}}';
  UPDATE matches SET draft_data='{"completedAt":2}';
  INSERT INTO game_attempts(id,session_id,match_id,ordinal,session_version,settings_revision,roster_hash,settings_hash,mapping_json,approved_by,command_key,command_hash,created_at)
  VALUES('attempt','session','match',1,1,1,'r','s','[{"slot":1,"playerId":"one","team":0},{"slot":2,"playerId":"two","team":1}]','one','k','h',1);`)
  return { sqlite, db: createSqliteD1Database(sqlite) }
}

const report = {
  contexts: [{ gameSpeed: 'GAMESPEED_ONLINE', bbgVersion: '1' }],
  coverage: { turns: [1, 2] },
  players: ['LEADER_TRAJAN', 'LEADER_SUK_VERCINGETORIX'].map((leader, i) => ({
    slot: i + 1,
    classification: 'major',
    identities: [{ leader, isHuman: true }],
  })),
} as unknown as CivupPostgameReport
const rows = [1, 2].flatMap(slot => [1, 2].map(turn => ({ slot, turn, metrics: { science: turn * slot } })))
test('migration captures the start tier once; only accepted humans contribute and the first complete set wins', async () => {
  const { sqlite, db } = await fixture()
  try {
    const ingest = (samples = rows) => ingestPaceSamples(db, 'attempt', report, samples)
    expect(await ingest()).toBe('skipped')
    sqlite.exec("UPDATE matches SET status='completed'")
    expect(await ingest()).toBe('skipped')
    sqlite.exec(
      `INSERT INTO season_match_reports(match_id,season_id,accepted_at,opponent_tiers) VALUES('match','s',3,'{"one":"tier1","two":"tier2"}')`,
    )
    const ai = structuredClone(report)
    ai.players[1]!.identities[0]!.isHuman = false
    expect(await ingestPaceSamples(db, 'attempt', ai, rows)).toBe('stored')
    expect(sqlite.query('SELECT DISTINCT player_id,rank_band FROM pace_samples').all()).toEqual([
      { player_id: 'one', rank_band: 'gladiator' },
    ])
    expect(await ingest([...rows, ...rows])).toBe('stored')
    expect(await ingest(rows.map(({ slot, turn }) => ({ slot, turn, metrics: { science: 100 } })))).toBe('retained')
    expect(sqlite.query('SELECT rank_band,metrics FROM pace_samples ORDER BY player_id,turn').all()).toEqual([
      { rank_band: 'gladiator', metrics: '{"science":1}' },
      { rank_band: 'gladiator', metrics: '{"science":2}' },
      { rank_band: null, metrics: '{"science":2}' },
      { rank_band: null, metrics: '{"science":4}' },
    ])
    sqlite.exec("UPDATE matches SET status='cancelled'")
    expect(sqlite.query('SELECT * FROM pace_samples').all()).toEqual([])
  } finally {
    sqlite.close()
  }
})

test('rebuild publishes only supported turns, including rank estimates and mode fallbacks, without identities', async () => {
  const { sqlite, db } = await fixture()
  try {
    const kv = createTestKv()
    for (let i = 0; i < 20; i++) {
      const id = `game${i}`
      sqlite.run("INSERT INTO matches(id,game_mode,status,created_at,season_id) VALUES(?,'1v1','completed',1,'s')", [
        id,
      ])
      sqlite.run("INSERT INTO season_match_reports(match_id,season_id,accepted_at) VALUES(?,'s',1)", [id])
      sqlite.run(
        `INSERT INTO game_attempts(id,session_id,match_id,ordinal,session_version,settings_revision,roster_hash,settings_hash,mapping_json,approved_by,command_key,command_hash,created_at)
      VALUES(?,?,?,1,1,1,'r','s','[]','one','k','h',1)`,
        [id, id, id],
      )
      sqlite.run(`INSERT INTO pace_sets VALUES(?,?,'token',1,1,'duel','online',NULL)`, [id, id])
      sqlite.run(`INSERT INTO pace_samples VALUES(?,'private-player',?,?,1,?)`, [
        id,
        i < 10 ? 'LEADER_TRAJAN' : 'LEADER_ALPHA',
        i < 10 ? 'elite' : 'squire',
        JSON.stringify({ cities: i + 1 }),
      ])
      if (i < 9)
        sqlite.run(`INSERT INTO pace_samples VALUES(?,'private-player','LEADER_TRAJAN','elite',2,'{"cities":3}')`, [id])
    }
    const app = new Hono<Env>()
    registerPublicStatisticsRoutes(app)
    const get = (query = 'mode=duel&rankBand=squire&speed=online') =>
      app.request(`/api/public/statistics/benchmarks/LEADER_TRAJAN?${query}`, {}, { KV: kv })
    expect((await rebuildBenchmarks(db, kv)).samples).toBe(29)
    expect(await (await get()).json()).toEqual([])
    await rebuildBenchmarks(db, kv, true)
    const response = await get()
    expect(response.headers.get('cache-control')).toContain('public')
    const result = await response.json<Benchmark[]>()
    expect(result.length).toBe(4)
    expect(JSON.stringify(result)).not.toContain('private-player')
    expect(result.every(b => b.cohort.source === 'civup' && b.points.length === 1 && b.points[0]?.turn === 1)).toBe(
      true,
    )
    const lookup = benchmarkLookup(result)
    const target = {
      leader: 'LEADER_TRAJAN',
      mode: 'duel',
      rankBand: 'squire',
      speed: 'online',
      source: 'civup',
    } as const
    expect(lookup(target, 'cities', 1)).toMatchObject({
      cohort: { estimate: 'rank-adjusted' },
      point: { n: 10, rankN: 10, modeN: 20 },
    })
    expect(lookup({ ...target, leader: 'LEADER_UNKNOWN' }, 'cities', 1)?.cohort.leader).toBe('*')
    expect((await get('playerId=1')).status).toBe(400)
    expect((await get('rankBand=elite')).status).toBe(400)
    sqlite.exec(`WITH RECURSIVE turns(n) AS (SELECT 3 UNION ALL SELECT n+1 FROM turns WHERE n<1010)
      INSERT INTO pace_samples SELECT match_id,player_id,leader,rank_band,n,metrics FROM pace_samples,turns WHERE turn=1`)
    expect((await rebuildBenchmarks(db, kv, true)).samples).toBe(20189)
    const extended = await (await get()).json<Benchmark[]>()
    expect(extended.every(b => b.points.length === 1009 && b.points.at(-1)?.turn === 1010)).toBe(true)
    expect(benchmarkLookup(extended)(target, 'cities', 1001)?.cohort.estimate).toBe('rank-adjusted')
    sqlite.run("UPDATE season_match_reports SET cancelled_at=2 WHERE match_id='game1'")
    await rebuildBenchmarks(db, kv, true)
    expect(await (await get()).json<Benchmark[]>()).toMatchObject([{ cohort: { leader: '*' } }])
  } finally {
    sqlite.close()
  }
})
