import { Database } from 'bun:sqlite'
import { describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { assertSeasonRecalculationCompactionTriggers } from '../../scripts/season-cancellation-sql.ts'

const migrationDir = new URL('../../../../packages/db/migrations/', import.meta.url)
const MODES = ['global', 'duel', 'duo', 'squad', 'ffa', 'red-death'] as const

async function applyMigrations(sqlite: Database, include: (name: string) => boolean) {
  const files = (await readdir(migrationDir)).filter(file => /^\d+_.*\.sql$/.test(file) && include(file)).sort()
  for (const file of files) {
    const migration = await Bun.file(new URL(file, migrationDir)).text()
    for (const statement of migration.split('--> statement-breakpoint')) {
      const sql = statement.trim()
      if (sql) sqlite.exec(sql)
    }
  }
}

/** An rp-v3 season with a configuration and an opening seed in every scope, then migration 0052. */
async function migratedSeason() {
  const sqlite = new Database(':memory:')
  await applyMigrations(sqlite, name => name < '0052')
  sqlite.run("insert into seasons(id, name, starts_at, season_number) values ('s1', 'Test season', 0, 1)")
  sqlite.run("insert into players(id, display_name, created_at) values ('p', 'p', 0)")
  sqlite.run(
    "insert into public_rating_calibrations(version, scope, source_digest, calibration, created_at) values ('c', 'global', 'd', '{}', 0)",
  )
  for (const mode of MODES) {
    sqlite.run(
      `insert into season_rating_configurations(season_id, mode, formula_version, calibration_version, rating_policy)
      values ('s1', '${mode}', 'f', 'c', 'rp-v3')`,
    )
    sqlite.run(
      `insert into public_rating_seeds(season_id, player_id, mode, rating, hidden_mu, hidden_sigma, source_mu, source_sigma,
        source_hidden_score, effective_at, formula_version, calibration_version, seed_version, evidence)
      values ('s1', 'p', '${mode}', 750, 25, 8, 25, 8, 19, 0, 'f', 'c', 'opening-compression-v1', '{}')`,
    )
  }
  await applyMigrations(sqlite, name => name >= '0052')
  return sqlite
}

const setPolicy = (sqlite: Database, mode: string, policy: string, offset = 0) =>
  sqlite.run(
    `update season_rating_configurations set rating_policy = '${policy}', public_rating_offset = ${offset} where mode = '${mode}'`,
  )

const rewriteSeed = (sqlite: Database, mode: string, version: string, state: string | null = '{"m":1}') =>
  sqlite.run(
    `update public_rating_seeds set rating = 900, hidden_mu = 1, hidden_sigma = 1.5, source_mu = 1, source_sigma = 1.5,
      source_hidden_score = 1, seed_version = '${version}', engine_state = ${state ? `'${state}'` : 'null'} where mode = '${mode}'`,
  )

/** Rewrites a mode seed's rp-v3 values and keeps its engine state, as the move back to rp-v3 does. */
const restoreSeed = (sqlite: Database, mode: string, version: string) =>
  sqlite.run(
    `update public_rating_seeds set rating = 750, hidden_mu = 25, hidden_sigma = 8, source_mu = 25, source_sigma = 8,
      source_hidden_score = 19, seed_version = '${version}' where mode = '${mode}'`,
  )

describe('combined rating migration', () => {
  test('rejects new rp-v4 configurations, including ones that rely on the column default', async () => {
    const sqlite = await migratedSeason()
    try {
      sqlite.run("insert into seasons(id, name, starts_at, season_number) values ('s2', 'Next season', 1, 2)")
      const insert = (columns: string, values: string) =>
        sqlite.run(
          `insert into season_rating_configurations(season_id, mode, formula_version, calibration_version${columns})
          values ('s2', 'duel', 'f', 'c'${values})`,
        )
      expect(() => insert('', '')).toThrow('retired')
      expect(() => insert(', rating_policy', ", 'rp-v4'")).toThrow('retired')
      insert(', rating_policy', ", 'hybrid-v1'")
    } finally {
      sqlite.close()
    }
  })

  test('switches each scope from rp-v3 once, to its own policy and without an offset', async () => {
    const sqlite = await migratedSeason()
    try {
      // Modes switch before the overall scope, which the combined switch updates last.
      for (const mode of [...MODES.filter(mode => mode !== 'global'), 'global' as const]) {
        const own = mode === 'global' ? 'shared-v1' : 'hybrid-v1'
        const other = mode === 'global' ? 'hybrid-v1' : 'shared-v1'
        expect(() => setPolicy(sqlite, mode, other)).toThrow('immutable')
        expect(() => setPolicy(sqlite, mode, 'rp-v4')).toThrow('immutable')
        if (mode === 'red-death') {
          expect(() => setPolicy(sqlite, mode, own)).toThrow('immutable')
          continue
        }
        expect(() => setPolicy(sqlite, mode, own, 5)).toThrow('immutable')
        setPolicy(sqlite, mode, own)
        expect(() => setPolicy(sqlite, mode, own)).toThrow('immutable')
        expect(() => setPolicy(sqlite, mode, other)).toThrow('immutable')
        // A mode may only move back to rp-v3 once the overall scope is on shared-v1.
        expect(() => setPolicy(sqlite, mode, 'rp-v3')).toThrow('immutable')
      }
      expect(() => sqlite.run("update season_rating_configurations set formula_version = 'x'")).toThrow('immutable')
      expect(() => sqlite.run('delete from season_rating_configurations')).toThrow('immutable')
    } finally {
      sqlite.close()
    }
  })

  test('rewrites each opening seed once, after its scope has switched', async () => {
    const sqlite = await migratedSeason()
    try {
      expect(() => rewriteSeed(sqlite, 'global', 'shared-v1-s8')).toThrow('immutable')
      setPolicy(sqlite, 'duel', 'hybrid-v1')
      setPolicy(sqlite, 'global', 'shared-v1')
      expect(() => rewriteSeed(sqlite, 'global', 'hybrid-v1-s8')).toThrow('immutable')
      expect(() => rewriteSeed(sqlite, 'duel', 'shared-v1-s8')).toThrow('immutable')
      expect(() => rewriteSeed(sqlite, 'global', 'shared-v1-s8', null)).toThrow('immutable')
      expect(() => sqlite.run('update public_rating_seeds set evidence = \'{"gamesPlayed":1}\'')).toThrow('immutable')
      expect(() => rewriteSeed(sqlite, 'red-death', 'new-player-v3')).toThrow('immutable')
      rewriteSeed(sqlite, 'global', 'shared-v1-s8')
      rewriteSeed(sqlite, 'duel', 'new-player-v3')
      expect(() => rewriteSeed(sqlite, 'global', 'shared-v1-s8')).toThrow('immutable')
      expect(() => rewriteSeed(sqlite, 'duel', 'hybrid-v1-s8')).toThrow('immutable')
      // Moving back to rp-v3 needs the mode's own settings on rp-v3 first.
      expect(() => restoreSeed(sqlite, 'duel', 'new-player-v1')).toThrow('immutable')
      expect(() => sqlite.run('delete from public_rating_seeds')).toThrow('immutable')
    } finally {
      sqlite.close()
    }
  })

  test('moves mode scopes back to rp-v3 once, only under the combined overall rating', async () => {
    const sqlite = await migratedSeason()
    try {
      for (const mode of ['duel', 'duo', 'squad', 'ffa']) setPolicy(sqlite, mode, 'hybrid-v1')
      expect(() => setPolicy(sqlite, 'duel', 'rp-v3')).toThrow('immutable')
      setPolicy(sqlite, 'global', 'shared-v1')
      rewriteSeed(sqlite, 'global', 'shared-v1-s8')
      rewriteSeed(sqlite, 'duel', 'hybrid-v1-s8', '{"d":0,"w":0.1,"e":2}')
      rewriteSeed(sqlite, 'duo', 'new-player-v3', '{"d":0,"w":0.1,"e":0}')
      expect(() => setPolicy(sqlite, 'global', 'rp-v3')).toThrow('immutable')
      expect(() => setPolicy(sqlite, 'red-death', 'hybrid-v1')).toThrow('immutable')
      expect(() => setPolicy(sqlite, 'duel', 'rp-v3', 5)).toThrow('immutable')
      expect(() => restoreSeed(sqlite, 'duel', 'opening-compression-v1')).toThrow('immutable')
      for (const mode of ['duel', 'duo', 'squad', 'ffa']) setPolicy(sqlite, mode, 'rp-v3')
      expect(() => setPolicy(sqlite, 'duel', 'hybrid-v1')).toThrow('immutable')
      expect(() => setPolicy(sqlite, 'duel', 'shared-v1')).toThrow('immutable')

      // The seed keeps its engine state, provenance and evidence, and takes an rp-v3 seed version.
      expect(() => restoreSeed(sqlite, 'duel', 'hybrid-v1-s8')).toThrow('immutable')
      expect(() => restoreSeed(sqlite, 'duel', 'new-player-v2')).toThrow('immutable')
      expect(() =>
        sqlite.run(
          "update public_rating_seeds set seed_version = 'new-player-v1', engine_state = '{\"d\":1}' where mode = 'duel'",
        ),
      ).toThrow('immutable')
      expect(() =>
        sqlite.run(
          "update public_rating_seeds set seed_version = 'new-player-v1', source_season_id = 's0' where mode = 'duel'",
        ),
      ).toThrow('immutable')
      expect(() => restoreSeed(sqlite, 'global', 'opening-compression-v1')).toThrow('immutable')
      expect(() => restoreSeed(sqlite, 'squad', 'opening-compression-v1')).toThrow('immutable')
      restoreSeed(sqlite, 'duel', 'opening-compression-v1')
      restoreSeed(sqlite, 'duo', 'new-player-v1')
      expect(() => restoreSeed(sqlite, 'duel', 'opening-compression-v1')).toThrow('immutable')
      const seeds = sqlite
        .query(
          "select mode, seed_version as version, engine_state as state from public_rating_seeds where mode in ('duel', 'duo') order by mode",
        )
        .all()
      expect(seeds).toEqual([
        { mode: 'duel', version: 'opening-compression-v1', state: '{"d":0,"w":0.1,"e":2}' },
        { mode: 'duo', version: 'new-player-v1', state: '{"d":0,"w":0.1,"e":0}' },
      ])
      expect(() => sqlite.run('delete from public_rating_seeds')).toThrow('immutable')
    } finally {
      sqlite.close()
    }
  })

  test('moves only active rp-v3 modes to shared-v1 once, with or without a previous engine state', async () => {
    const sqlite = await migratedSeason()
    try {
      setPolicy(sqlite, 'duel', 'hybrid-v1')
      setPolicy(sqlite, 'global', 'shared-v1')
      rewriteSeed(sqlite, 'duel', 'hybrid-v1-s8')
      expect(() => setPolicy(sqlite, 'duo', 'shared-v1')).toThrow('immutable')
      sqlite.run('update seasons set active=1')
      expect(() => setPolicy(sqlite, 'red-death', 'shared-v1')).toThrow('immutable')
      expect(() => setPolicy(sqlite, 'duel', 'shared-v1')).toThrow('immutable')
      setPolicy(sqlite, 'duel', 'rp-v3')
      restoreSeed(sqlite, 'duel', 'opening-compression-v1')
      for (const mode of ['duel', 'duo', 'squad', 'ffa']) {
        const rewrite = () =>
          sqlite.run(`update public_rating_seeds set rating=800, seed_version='shared-v1-s8',
          engine_state='{"m":0.24}' where mode='${mode}'`)
        expect(rewrite).toThrow('immutable')
        expect(() => setPolicy(sqlite, mode, 'shared-v1', 1)).toThrow('immutable')
        setPolicy(sqlite, mode, 'shared-v1')
        expect(() => rewriteSeed(sqlite, mode, 'hybrid-v1-s8')).toThrow('immutable')
        expect(() => rewriteSeed(sqlite, mode, 'shared-v1-s8')).toThrow('immutable')
        rewrite()
        expect(rewrite).toThrow('immutable')
        expect(() => setPolicy(sqlite, mode, 'rp-v3')).toThrow('immutable')
      }
    } finally {
      sqlite.close()
    }
  })

  test('the active season saves the pre-switch role even for players with results to cancel', async () => {
    const sqlite = new Database(':memory:')
    try {
      await applyMigrations(sqlite, name => name < '0061')
      sqlite.exec(`
        insert into seasons(id,name,starts_at,season_number,active) values ('s1','Current',0,1,1);
        insert into players(id,display_name,created_at) values ('p','Player',0);
        insert into season_rating_states(season_id,player_id,mode,mu,sigma,season_games,evidence,updated_at)
          values ('s1','p','global',0,1,5,'{}',1);
        insert into division_rank_policies(guild_id,season_id,version,phase,config_json,updated_at)
          values ('guild','s1','combined-v1','active','{}',1);
        insert into division_rank_states(guild_id,player_id,result_json,desired_role_id)
          values ('guild','p','{"band":{"minimum":900}}','previous-role');
      `)
      await applyMigrations(sqlite, name => name.startsWith('0061_'))
      sqlite.exec("update division_rank_states set desired_role_id='new-role', result_json='{}'")
      expect(sqlite.query('select * from season_opening_divisions').get()).toEqual({
        season_id: 's1',
        guild_id: 'guild',
        player_id: 'p',
        result_json: '{"band":{"minimum":900}}',
        desired_role_id: 'previous-role',
      })
    } finally {
      sqlite.close()
    }
  })

  test('placement switches the active overall rank first and preserves seed sources and evidence', async () => {
    const sqlite = await migratedSeason()
    try {
      const switchToPlacement = (mode: string) => setPolicy(sqlite, mode, 'placement-v1')
      const seed = (mode: string, version: string, extra = '') =>
        sqlite.run(`update public_rating_seeds set rating=810, hidden_mu=2, hidden_sigma=3,
          seed_version='${version}', engine_state='{"placement":1}' ${extra} where mode='${mode}'`)
      setPolicy(sqlite, 'duel', 'hybrid-v1')
      setPolicy(sqlite, 'global', 'shared-v1')
      rewriteSeed(sqlite, 'global', 'shared-v1-s8')
      rewriteSeed(sqlite, 'duel', 'hybrid-v1-s8')
      sqlite.run('update seasons set active=1')
      expect(() => switchToPlacement('global')).toThrow('immutable')
      setPolicy(sqlite, 'duel', 'rp-v3')
      restoreSeed(sqlite, 'duel', 'new-player-v1')
      expect(() => switchToPlacement('duel')).toThrow('immutable')
      expect(() => seed('global', 'placement-v1-s8')).toThrow('immutable')
      sqlite.run('update seasons set active=0')
      expect(() => switchToPlacement('global')).toThrow('immutable')
      sqlite.run('update seasons set active=1')
      switchToPlacement('global')
      expect(() => switchToPlacement('red-death')).toThrow('immutable')
      expect(() => setPolicy(sqlite, 'duo', 'hybrid-v1')).toThrow('immutable')
      expect(() => seed('duel', 'new-player-v4')).toThrow('immutable')
      for (const mode of ['duel', 'duo', 'squad', 'ffa']) switchToPlacement(mode)
      expect(() => seed('duo', 'placement-v1-s8')).toThrow('immutable')
      sqlite.run('update seasons set active=0')
      expect(() => seed('global', 'placement-v1-s8')).toThrow('immutable')
      sqlite.run('update seasons set active=1')
      for (const mode of ['global', 'duel']) {
        const version = mode === 'global' ? 'placement-v1-s8' : 'new-player-v4'
        expect(() => seed(mode, version, ', source_mu=99')).toThrow('immutable')
        expect(() => seed(mode, version, ", evidence='changed'")).toThrow('immutable')
        expect(() => seed(mode, 'new-player-v3')).toThrow('immutable')
        seed(mode, version)
        expect(() => seed(mode, version)).toThrow('immutable')
        expect(() => setPolicy(sqlite, mode, mode === 'global' ? 'shared-v1' : 'rp-v3')).toThrow('immutable')
      }
    } finally {
      sqlite.close()
    }
  })

  test('stores engine state as exact JSON and matches the reviewed recalculation triggers', async () => {
    const sqlite = await migratedSeason()
    try {
      const state = { m: 0.1 + 0.2, v: 2.1375 / 3 }
      sqlite.run(
        `insert into season_rating_states(season_id, player_id, mode, mu, sigma, evidence, updated_at, engine_state)
        values ('s1', 'p', 'global', 0, 1, '{}', 0, ?)`,
        [JSON.stringify(state)],
      )
      const stored = sqlite.query('select engine_state as state from season_rating_states').get() as { state: string }
      expect(JSON.parse(stored.state)).toEqual(state)
      expect(() => sqlite.run("update season_rating_states set engine_state = 'x'")).toThrow()
      const triggers = sqlite.query("select name, tbl_name, sql from sqlite_master where type = 'trigger'").all()
      expect(() => assertSeasonRecalculationCompactionTriggers(triggers as never)).not.toThrow()
    } finally {
      sqlite.close()
    }
  })
})
