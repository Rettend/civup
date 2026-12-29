import type { PlacementState } from '@civup/rating'
import { expect, spyOn, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { seasons } from '@civup/db'
import { DEFAULT_SIGMA, placementPrior, updatePlacement } from '@civup/rating'
import { endRankedSeason, finalizeRankedSeason, runRawSeasonBatch } from '../../src/services/season/lifecycle.ts'
import { SEASON_REPORTING_WINDOW_MS } from '../../src/services/season/policy.ts'
import { prepareSeasonPolicyChange, prepareSeasonReplay, checkSeasonReplay } from '../../src/services/season/replay.ts'
import { runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { prepareRpSeasonOpening } from '../../src/services/season/start.ts'
import { addDivisionPolicy, createRankedSeasonFixture } from '../helpers/ranked-season.ts'

test('the opening of a later season starts from the previous ranked season, resets uncertainty by the factor, and cannot run twice', async () => {
  const f = await createRankedSeasonFixture()
  try {
    await f.reportGame('m0', 'p0', 'p1', 2000, 2500)
    await endRankedSeason(f.db, { now: 5000 })
    await f.reportGame('late', 'p2', 'p3', 4500, 6000)
    const deadline = 5000 + SEASON_REPORTING_WINDOW_MS
    await finalizeRankedSeason(f.db, { now: deadline })
    const [previous] = await f.db.select().from(seasons).where(eq(seasons.id, 's2'))
    f.sqlite.exec("UPDATE rating_maintenance SET state = 'paused', generation = 3")

    const opening = await prepareRpSeasonOpening(f.db, {
      seasonNumber: 3,
      startsAt: deadline + 1,
      resetFactor: 0.5,
      generation: 3,
      previous: previous!,
    })
    await runRawSeasonBatch(f.db, opening.statements)

    const finals = f.sqlite
      .query("SELECT player_id, mode, mu, sigma FROM season_rating_states WHERE season_id = 's2'")
      .all() as Array<{
      player_id: string
      mode: string
      mu: number
      sigma: number
    }>
    const seeds = f.sqlite
      .query(
        "SELECT player_id, mode, hidden_mu, hidden_sigma, source_season_id FROM public_rating_seeds WHERE season_id = 's3'",
      )
      .all() as Array<{
      player_id: string
      mode: string
      hidden_mu: number
      hidden_sigma: number
      source_season_id: string
    }>
    expect(seeds).toHaveLength(finals.length)
    for (const seed of seeds) {
      const final = finals.find(row => row.player_id === seed.player_id && row.mode === seed.mode)!
      expect(seed.source_season_id).toBe('s2')
      expect(seed.hidden_mu).toBeCloseTo(final.mu, 10)
      expect(seed.hidden_sigma).toBeCloseTo(final.sigma + (DEFAULT_SIGMA - final.sigma) * 0.5, 10)
    }
    // The late winner is part of the opening.
    expect(seeds.some(seed => seed.player_id === 'p2' && seed.mode === 'duel')).toBe(true)
    expect(f.sqlite.query("SELECT reset_factor FROM seasons WHERE id = 's3'").get()).toEqual({ reset_factor: 0.5 })

    // Running the same batch again changes nothing.
    await expect(runRawSeasonBatch(f.db, opening.statements)).rejects.toThrow()
    expect(f.sqlite.query("SELECT count(*) AS n FROM public_rating_seeds WHERE season_id = 's3'").get()).toEqual({
      n: seeds.length,
    })
    expect(f.sqlite.query("SELECT count(*) AS n FROM seasons WHERE id = 's3'").get()).toEqual({ n: 1 })
  } finally {
    f.close()
  }
})

test('the next combined season replays only the preceding season from the prior for each scope', async () => {
  const f = await createRankedSeasonFixture()
  try {
    await f.reportGame('first', 'p0', 'p1', 2000, 2500)
    f.sqlite.run("update matches set status='completed', completed_at=2500")
    f.sqlite.run("update rating_maintenance set state='paused', generation=3")
    const change = await prepareSeasonPolicyChange(f.db, 's2', { ratingPolicy: 'combined' }, 3000)
    await runAtomicSeasonBatch(f.db, change.queries)
    f.sqlite.run("update rating_maintenance set state='open', generation=4")
    await addDivisionPolicy(f)
    f.sqlite.run("update division_rank_states set desired_role_id='role-a' where player_id='p0'")
    const saved = () =>
      f.sqlite
        .query("select result_json, desired_role_id, applied_role_id from division_rank_states where player_id='p0'")
        .get()
    const before = saved()
    await endRankedSeason(f.db, { now: 5000 })
    const deadline = 5000 + SEASON_REPORTING_WINDOW_MS
    await finalizeRankedSeason(f.db, { now: deadline })
    const peak = f.sqlite
      .query("select rating from season_peak_mode_ranks where player_id='p0' and mode='duel' and season_id='s2'")
      .get()
    expect(peak).toEqual(
      f.sqlite
        .query(
          "select public_rating_after as rating from player_rating_events where player_id='p0' and mode='duel' and match_id='first'",
        )
        .get(),
    )
    const [previous] = await f.db.select().from(seasons).where(eq(seasons.id, 's2'))
    f.sqlite.exec("UPDATE rating_maintenance SET state='paused', generation=5")
    const opening = await prepareRpSeasonOpening(f.db, {
      seasonNumber: 3,
      startsAt: deadline + 1,
      resetFactor: 0.5,
      generation: 5,
      previous: previous!,
    })
    await runRawSeasonBatch(f.db, opening.statements)
    expect(saved()).toEqual(before)
    expect(
      f.sqlite
        .query("select mode from season_rating_configurations where season_id='s3' and rating_policy!='shared-v1'")
        .all(),
    ).toEqual([{ mode: 'red-death' }])
    const seed = (mode: string) =>
      f.sqlite
        .query(
          "select rating, json_extract(engine_state,'$.k') k, json_extract(engine_state,'$.e') e from public_rating_seeds where season_id='s3' and player_id='p0' and mode=?",
        )
        .get(mode)
    expect(
      f.sqlite
        .query("select seed_version from public_rating_seeds where season_id='s3' and player_id='p0' and mode='duel'")
        .get(),
    ).toEqual({ seed_version: 'shared-v1-s2' })
    expect(seed('duel')).toEqual(seed('global'))
    expect(seed('duel')).toMatchObject({ k: 1, e: 1 })
    expect(seed('duo')).toEqual({ k: 0, e: 0, rating: 750 })
    f.sqlite.run("update rating_maintenance set state='open', generation=6")
    f.sqlite.run("update seasons set public_reads_enabled=1 where id='s3'")
    await f.reportGame('second', 'p1', 'p0', deadline + 10, deadline + 15, 's3')
    f.sqlite.run("update matches set status='completed', completed_at=? where id='second'", [deadline + 15])
    expect(await checkSeasonReplay(f.db, 's3', deadline + 20)).toBeGreaterThan(0)
  } finally {
    f.close()
  }
})
async function setupPlacement(f: Awaited<ReturnType<typeof createRankedSeasonFixture>>) {
  for (let i = 0; i < 5; i++) await f.reportGame(`game-${i}`, 'p0', 'p1', 2000 + i * 10, 2005 + i * 10)
  f.sqlite.run("update matches set status='completed', completed_at=created_at+5")
  f.sqlite.run("update rating_maintenance set state='paused', generation=3")
  for (const change of [
    { ratingPolicy: 'combined', hybridModes: true },
    { ratingPolicy: 'independent-modes' },
  ] as const) {
    const prepared = await prepareSeasonPolicyChange(f.db, 's2', change, 3000)
    await runAtomicSeasonBatch(f.db, prepared.queries)
  }
  // Placement converts only Season 8 to Season 9.
  const placement = () => prepareSeasonPolicyChange(f.db, 's2', { ratingPolicy: 'placement' }, 3000)
  await expect(placement()).rejects.toThrow('Placement can only open Season 9 from Season 8.')
  f.sqlite.run("update seasons set season_number=9 where id='s2'")
  await expect(placement()).rejects.toThrow('Placement can only open Season 9 from Season 8.')
  f.sqlite.exec("update seasons set season_number=8 where id='s1'; update seasons set season_number=7 where id='s2'")
  await expect(placement()).rejects.toThrow('Placement can only open Season 9 from Season 8.')
  f.sqlite.run("update seasons set season_number=9 where id='s2'")
  await runAtomicSeasonBatch(f.db, (await placement()).queries)
  f.sqlite.exec("update seasons set season_number=2 where id='s2'; update seasons set season_number=1 where id='s1'")
  f.sqlite.run("update rating_maintenance set state='open', generation=4")
}

test('Placement widens uncertainty without a boost and keeps a role until the first ranked game', async () => {
  const f = await createRankedSeasonFixture()
  try {
    await setupPlacement(f)
    await addDivisionPolicy(f)
    f.sqlite.run("update division_rank_states set desired_role_id='role-a' where player_id='p0'")
    const role = () => f.sqlite.query("select desired_role_id from division_rank_states where player_id='p0'").get()
    await endRankedSeason(f.db, { now: 5000 })
    const deadline = 5000 + SEASON_REPORTING_WINDOW_MS
    await finalizeRankedSeason(f.db, { now: deadline })
    const [previous] = await f.db.select().from(seasons).where(eq(seasons.id, 's2'))
    f.sqlite.exec("UPDATE rating_maintenance SET state='paused', generation=5")
    const opening = await prepareRpSeasonOpening(f.db, {
      seasonNumber: 3,
      startsAt: deadline + 1,
      resetFactor: 0.5,
      generation: 5,
      previous: previous!,
    })
    await runRawSeasonBatch(f.db, opening.statements)
    expect(role()).toEqual({ desired_role_id: 'role-a' })
    const rows = f.sqlite
      .query(`select next.player_id as id,next.mode,next.mu,next.sigma,next.public_rating as rp,next.season_games as games,
      old.mu as oldMu,old.sigma as oldSigma,old.public_rating as oldRp,
      json_extract(next.evidence,'$.effectiveGames') as e,json_extract(old.engine_state,'$.e') as oldE
      from season_rating_states next join season_rating_states old using(player_id,mode)
      where old.season_id='s2' and next.season_id='s3' and next.mode!='red-death'`)
      .all() as Array<{
      id: string
      mode: string
      mu: number
      sigma: number
      rp: number
      games: number
      oldMu: number
      oldSigma: number
      oldRp: number
      e: number
      oldE: number
    }>
    for (const row of rows) {
      expect(row.games).toBe(0)
      expect(row.e).toBe(row.oldE)
      expect(row.mu).toBeLessThanOrEqual(row.oldMu)
      expect(row.rp).toBeLessThanOrEqual(row.oldRp)
      if (row.oldE) expect(row.sigma).toBeGreaterThan(row.oldSigma)
    }
    for (const mode of ['global', 'duel']) {
      const high = rows.find(row => row.mode === mode && row.id === 'p0')!
      const low = rows.find(row => row.mode === mode && row.id === 'p1')!
      expect(high.e).toBe(5)
      expect(high.mu).toBeCloseTo((3 * high.oldMu + low.oldMu) / 4, 12)
      expect(low.mu).toBe(low.oldMu)
    }
    f.sqlite.run("update rating_maintenance set state='open', generation=6")
    f.sqlite.run("update seasons set public_reads_enabled=1 where id='s3'")
    const globalState = (id: string): PlacementState => {
      const row = f.sqlite
        .query("select engine_state from season_rating_states where season_id='s3' and player_id=? and mode='global'")
        .get(id) as { engine_state: string }
      return JSON.parse(row.engine_state)
    }
    const winner = globalState('p1')
    const loser = globalState('p0')
    expect(winner.last).toBe(0)
    expect(loser.last).toBe(0)
    expect(winner.v).toBeCloseTo(
      (rows.find(row => row.id === 'p1' && row.mode === 'global')!.oldSigma ** 2 + placementPrior().v) / 2,
      12,
    )
    const acceptedAt = deadline + 1 + 7 * 86400000
    await f.reportGame('return', 'p1', 'p0', acceptedAt - 5, acceptedAt, 's3')
    expect(globalState('p1')).toEqual(updatePlacement([[winner], [loser]], 7, false)[0]![0])
    f.sqlite.run("update matches set status='completed', completed_at=? where id='return'", [acceptedAt])
    expect(role()).not.toEqual({ desired_role_id: 'role-a' })
    const cancel = await prepareSeasonReplay(f.db, 's3', { matchId: 'return', cancel: true }, acceptedAt + 1)
    await runAtomicSeasonBatch(f.db, cancel.queries)
    expect(role()).toEqual({ desired_role_id: 'role-a' })
    expect(await checkSeasonReplay(f.db, 's3', acceptedAt + 5)).toBeGreaterThan(0)
  } finally {
    f.close()
  }
})

test('Placement starts only a missing scope fresh and rejects a malformed saved state', async () => {
  const f = await createRankedSeasonFixture()
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await setupPlacement(f)
    await endRankedSeason(f.db, { now: 5000 })
    const deadline = 5000 + SEASON_REPORTING_WINDOW_MS
    await finalizeRankedSeason(f.db, { now: deadline })
    const [previous] = await f.db.select().from(seasons).where(eq(seasons.id, 's2'))
    f.sqlite.exec("update rating_maintenance set state='paused', generation=5")
    const prepare = () =>
      prepareRpSeasonOpening(f.db, {
        seasonNumber: 3,
        startsAt: deadline + 1,
        resetFactor: 0.5,
        generation: 5,
        previous: previous!,
      })
    f.sqlite.run(
      "update season_rating_states set engine_state='{}' where season_id='s2' and player_id='p1' and mode='duel'",
    )
    await expect(prepare()).rejects.toThrow('Season state has no combined rating')
    f.sqlite.run("delete from season_rating_states where season_id='s2' and player_id='p1' and mode='duel'")
    const opening = await prepare()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Missing Placement'), {
      seasonId: 's2',
      playerId: 'p1',
      mode: 'duel',
    })
    await runRawSeasonBatch(f.db, opening.statements)
    const seed = f.sqlite
      .query(
        "select rating, engine_state, evidence, last_played_at from public_rating_seeds where season_id='s3' and player_id='p1' and mode='duel'",
      )
      .get() as { rating: number; engine_state: string; evidence: string; last_played_at: number | null }
    expect(seed.rating).toBe(750)
    expect(JSON.parse(seed.engine_state)).toEqual(placementPrior())
    expect(new Set(Object.values(JSON.parse(seed.evidence)))).toEqual(new Set([0]))
    expect(seed.last_played_at).toBeNull()
    expect(
      f.sqlite
        .query(
          "select games_played,wins,effective_games,public_rating from player_ratings where player_id='p1' and mode='duel'",
        )
        .get(),
    ).toEqual({ games_played: 0, wins: 0, effective_games: 0, public_rating: 750 })
    expect(
      f.sqlite
        .query(
          "select json_extract(engine_state,'$.e') e from season_rating_states where player_id='p1' and season_id='s3' and mode='global'",
        )
        .get(),
    ).toEqual({ e: 5 })
    expect(
      f.sqlite
        .query(
          "select count(distinct mu) n from season_rating_states where player_id='p0' and mode='duel' and season_id in ('s2','s3')",
        )
        .get(),
    ).toEqual({ n: 1 })
    expect(
      f.sqlite
        .query(
          "select engine_state from public_rating_seeds where season_id='s3' and player_id='p1' and mode='red-death'",
        )
        .get(),
    ).toEqual({ engine_state: null })
  } finally {
    warn.mockRestore()
    f.close()
  }
})
