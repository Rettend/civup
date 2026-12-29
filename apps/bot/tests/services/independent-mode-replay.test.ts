import type { Database } from '@civup/db'
import type { Database as SqliteDatabase } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { matches, matchParticipants } from '@civup/db'
import { calibratePublicRatings, combinedModePrior, publicOpeningSeed } from '@civup/rating'
import { newPlayerSeedFields } from '../../src/services/season/rating-rules.ts'
import {
  checkSeasonReplay,
  independentModeSeed,
  prepareSeasonPolicyChange,
  prepareSeasonReplay,
} from '../../src/services/season/replay.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { cloneDatabase } from '../helpers/local-recalculation.ts'
import { buildSyntheticSeason, SYNTHETIC_SEASON_ID } from '../helpers/synthetic-season.ts'

const NOW = 9_000_000
type Copy = ReturnType<typeof cloneDatabase>

function setMaintenance(sqlite: SqliteDatabase, state: 'paused' | 'open') {
  sqlite.run('update rating_maintenance set state=?, generation=generation+1', [state])
}

/** `hybrid` is the earlier switch that also moved every mode to hybrid-v1. */
async function changePolicy(
  copy: Copy,
  ratingPolicy: 'combined' | 'hybrid' | 'independent-modes' | 'shared-modes' | 'placement',
) {
  setMaintenance(copy.sqlite, 'paused')
  const prepared = await prepareSeasonPolicyChange(
    copy.db as unknown as Database,
    SYNTHETIC_SEASON_ID,
    ratingPolicy === 'hybrid' ? { ratingPolicy: 'combined', hybridModes: true } : { ratingPolicy },
    NOW,
  )
  await copy.db.batch(prepared.queries as never)
  setMaintenance(copy.sqlite, 'open')
  return prepared
}

/** Reports a game through the normal report path. Team games list the winning team first. */
async function reportLive(copy: Copy, id: string, gameMode: '1v1' | '2v2' | 'ffa', ids: string[], at: number) {
  const db = copy.db as unknown as Database
  const size = gameMode === 'ffa' ? 0 : ids.length / 2
  await db.insert(matches).values({
    id,
    seasonId: SYNTHETIC_SEASON_ID,
    gameMode,
    createdAt: at,
    status: 'active',
    draftData: JSON.stringify({ completedAt: at + 1, permanentAlly: false }),
  })
  await db.insert(matchParticipants).values(
    ids.map((playerId, index) => ({
      matchId: id,
      playerId,
      team: gameMode === 'ffa' ? index : index < size ? 0 : 1,
      placement: gameMode === 'ffa' ? index + 1 : index < size ? 1 : 2,
    })),
  )
  const [match] = await db.select().from(matches).where(eq(matches.id, id))
  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
  const prepared = await prepareSeasonReport(db, {
    match: match!,
    participants,
    acceptedAt: at + 1,
    now: at + 1,
    opponentTierByPlayerId: new Map(ids.map(playerId => [playerId, 'tier1'])),
  })
  await runAtomicSeasonBatch(db, prepared.queries)
  await db
    .update(matches)
    .set({ status: 'completed', completedAt: at + 1 })
    .where(eq(matches.id, id))
  return prepared.queries.length
}

const rows = (copy: Copy, sql: string) => copy.sqlite.query(sql).all() as Array<Record<string, unknown>>

/** Mode rows as the acceptance check compares them: hidden rating, RP and effective games. */
function modeStates(copy: Copy) {
  return rows(
    copy,
    `select player_id, mode, mu, sigma, public_rating, season_games, season_wins, coalesce(json_extract(evidence, '$.effectiveGames'), 0) as effective_games
    from season_rating_states where mode in ('duel', 'duo', 'squad', 'ffa') order by player_id, mode`,
  )
}

/** Everything the overall rating and roles are made of. */
function overall(copy: Copy) {
  const drop = (list: Array<Record<string, unknown>>, ...fields: string[]) =>
    list.map(row => Object.fromEntries(Object.entries(row).filter(([field]) => !fields.includes(field))))
  return {
    states: drop(
      rows(copy, "select * from season_rating_states where mode in ('global', 'red-death') order by player_id, mode"),
      'updated_at',
    ),
    live: drop(
      rows(copy, "select * from player_ratings where mode in ('global', 'red-death') order by player_id, mode"),
      'updated_at',
    ),
    events: rows(
      copy,
      "select * from player_rating_events where mode in ('global', 'red-death') order by match_id, player_id, mode",
    ),
    checkpoints: rows(
      copy,
      "select * from season_rating_checkpoints where mode in ('global', 'red-death') order by player_id, mode, sequence",
    ),
    seeds: rows(
      copy,
      "select * from public_rating_seeds where mode in ('global', 'red-death') order by player_id, mode",
    ),
    divisions: drop(rows(copy, 'select * from division_rank_states order by guild_id, player_id'), 'next_check_at'),
    peaks: rows(copy, 'select * from season_peak_division_ranks order by player_id'),
    modePeaks: rows(copy, 'select * from season_peak_mode_ranks order by player_id, mode'),
  }
}

const close = (a: unknown, b: unknown) =>
  typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a)) : a === b

function sameRows(actual: Array<Record<string, unknown>>, expected: Array<Record<string, unknown>>) {
  expect(actual.length).toBe(expected.length)
  const mismatches = actual.flatMap((row, index) =>
    Object.keys(row)
      .filter(field => !close(row[field], expected[index]![field]))
      .map(field => ({ row: index, field, actual: row[field], expected: expected[index]![field] })),
  )
  expect(mismatches.slice(0, 5)).toEqual([])
}

describe('independent mode ratings under the combined rank', () => {
  let season: Awaited<ReturnType<typeof buildSyntheticSeason>>
  beforeAll(async () => {
    season = await buildSyntheticSeason({
      duel: 16,
      duo: 8,
      squad: 3,
      ffa: 4,
      redDeath: 2,
      players: 32,
      seeded: 20,
      idle: 3,
      divisions: true,
      openingRule: true,
    })
  }, 300_000)
  afterAll(() => season.close())

  test('Placement live reports, corrections and cancellations replay from independent checkpoints', async () => {
    const live = cloneDatabase(season.sqlite)
    const db = live.db as unknown as Database
    try {
      await changePolicy(live, 'hybrid')
      await changePolicy(live, 'independent-modes')
      const red = overall(live).states.filter(row => row.mode === 'red-death')
      await changePolicy(live, 'placement')
      expect(overall(live).states.filter(row => row.mode === 'red-death')).toEqual(red)
      const ids = season.ids.slice(0, 4)
      const other = () => modeStates(live).filter(row => row.mode !== 'duel' && row.mode !== 'duo')
      const saved = other()
      await reportLive(live, 'one', '1v1', ids.slice(0, 2), 500_000)
      await reportLive(live, 'two', '2v2', ids, 500_100)
      await reportLive(live, 'three', '1v1', ids.slice(1, 3), 500_200)
      expect(await checkSeasonReplay(db, SYNTHETIC_SEASON_ID, NOW)).toBeGreaterThan(0)
      const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'one'))
      for (const row of participants) row.placement = row.placement === 1 ? 2 : 1
      const substitutes = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, 'three'))
      const outgoing = substitutes.find(row => row.playerId === ids[1])!
      outgoing.playerId = ids[3]!
      for (const change of [
        { matchId: 'one', participants },
        { matchId: 'three', participants: substitutes },
        { matchId: 'two', cancel: true },
      ] as const) {
        const prepared = await prepareSeasonReplay(db, SYNTHETIC_SEASON_ID, change, NOW + 1)
        await runAtomicSeasonBatch(db, prepared.queries)
        expect(await checkSeasonReplay(db, SYNTHETIC_SEASON_ID, NOW + 2)).toBeGreaterThan(0)
        expect(other()).toEqual(saved)
      }
    } finally {
      live.sqlite.close()
    }
  }, 300_000)

  test('reproduces the rp-v3 mode ratings and leaves the overall rating, roles and peaks unchanged', async () => {
    const original = cloneDatabase(season.sqlite)
    const copy = cloneDatabase(season.sqlite)
    try {
      await changePolicy(copy, 'hybrid')
      const combined = overall(copy)
      const prepared = await changePolicy(copy, 'independent-modes')
      expect(prepared.summary.global).toBeDefined()

      expect(rows(copy, 'select mode, rating_policy from season_rating_configurations order by mode')).toEqual([
        { mode: 'duel', rating_policy: 'rp-v3' },
        { mode: 'duo', rating_policy: 'rp-v3' },
        { mode: 'ffa', rating_policy: 'rp-v3' },
        { mode: 'global', rating_policy: 'shared-v1' },
        { mode: 'red-death', rating_policy: 'rp-v3' },
        { mode: 'squad', rating_policy: 'rp-v3' },
      ])
      const seedSql =
        "select player_id, mode, rating, hidden_mu, hidden_sigma, seed_version from public_rating_seeds where mode in ('duel', 'duo', 'squad', 'ffa') order by player_id, mode"
      expect(rows(copy, seedSql)).toEqual(rows(original, seedSql))
      expect(
        rows(
          copy,
          "select count(*) as n from public_rating_seeds where mode in ('duel', 'duo', 'squad', 'ffa') and engine_state is null",
        ),
      ).toEqual([{ n: 0 }])

      sameRows(modeStates(copy), modeStates(original))
      const eventSql = `select match_id, player_id, mode, rating_before_mu, rating_before_sigma, rating_after_mu, rating_after_sigma,
        public_rating_before, public_rating_after, team_size, opponent_rating
        from player_rating_events where mode in ('duel', 'duo', 'squad', 'ffa') order by match_id, player_id, mode`
      sameRows(rows(copy, eventSql), rows(original, eventSql))
      const live = `select player_id, mode, mu, sigma, public_rating, effective_games from player_ratings where mode in ('duel', 'duo', 'squad', 'ffa') order by player_id, mode`
      sameRows(rows(copy, live), rows(original, live))

      expect(overall(copy)).toEqual(combined)
      // A correction replays from the new chains and reproduces them.
      expect(await checkSeasonReplay(copy.db as unknown as Database, SYNTHETIC_SEASON_ID, NOW)).toBeGreaterThan(0)
      await expect(changePolicy(copy, 'independent-modes')).rejects.toThrow('not on the combined rank')
    } finally {
      original.sqlite.close()
      copy.sqlite.close()
    }
  }, 300_000)

  test('switching directly matches a switch through hybrid and rp-v3, including every opening and checkpoint', async () => {
    const direct = cloneDatabase(season.sqlite)
    const twoStep = cloneDatabase(season.sqlite)
    try {
      const prepared = await changePolicy(direct, 'combined')
      expect(prepared.summary.global).toBeDefined()
      await changePolicy(twoStep, 'hybrid')
      await changePolicy(twoStep, 'independent-modes')
      const previous = overall(twoStep)
      await changePolicy(twoStep, 'shared-modes')
      expect(overall(twoStep)).toEqual(previous)

      const policies = 'select mode, rating_policy from season_rating_configurations order by mode'
      expect(rows(direct, policies)).toEqual(rows(twoStep, policies))
      expect(
        rows(direct, policies).every(row => row.rating_policy === (row.mode === 'red-death' ? 'rp-v3' : 'shared-v1')),
      ).toBe(true)
      const drop = (list: Array<Record<string, unknown>>, ...fields: string[]) =>
        list.map(row => Object.fromEntries(Object.entries(row).filter(([field]) => !fields.includes(field))))
      for (const [sql, ...skip] of [
        ['select * from public_rating_seeds order by player_id, mode'],
        ['select * from season_rating_states order by player_id, mode', 'updated_at', 'revision'],
        ['select * from player_ratings order by player_id, mode', 'updated_at'],
        ['select * from player_rating_events order by match_id, player_id, mode', 'updated_at'],
        ['select * from season_rating_checkpoints order by player_id, mode, sequence'],
      ] as const)
        sameRows(drop(rows(direct, sql), ...skip), drop(rows(twoStep, sql), ...skip))
      // Saved divisions are marked for a new check at the time of the write.
      const withoutCheckTime = (copy: Copy) => {
        const { divisions, ...rest } = overall(copy)
        return { ...rest, divisions: drop(divisions, 'pending_since') }
      }
      expect(withoutCheckTime(direct)).toEqual(withoutCheckTime(twoStep))

      // The new chains replay, and the change cannot run twice.
      expect(await checkSeasonReplay(direct.db as unknown as Database, SYNTHETIC_SEASON_ID, NOW)).toBeGreaterThan(0)
      await expect(changePolicy(direct, 'shared-modes')).rejects.toThrow('rp-v3 mode ratings')
      await expect(changePolicy(direct, 'combined')).rejects.toThrow('already uses the new rating rules')
      await expect(changePolicy(direct, 'independent-modes')).rejects.toThrow('not on the combined rank')
    } finally {
      direct.sqlite.close()
      twoStep.sqlite.close()
    }
  }, 300_000)

  test('live games after the change move only their own mode and match a recalculation that includes them', async () => {
    const ids = season.ids
    const games: Array<[string, '1v1' | '2v2' | 'ffa', string[]]> = [
      ['later-duel', '1v1', [ids[3]!, ids[7]!]],
      ['later-duo', '2v2', [ids[1]!, ids[4]!, ids[9]!, ids[2]!]],
      ['later-ffa', 'ffa', ids.slice(0, 6)],
      // A returning player who never played this season, in a mode they have no rating in yet.
      ['later-new', 'ffa', [ids[ids.length - 1]!, ids[11]!, ids[12]!]],
    ]
    const live = cloneDatabase(season.sqlite)
    const recalculated = cloneDatabase(season.sqlite)
    try {
      await changePolicy(live, 'hybrid')
      await changePolicy(live, 'independent-modes')
      await changePolicy(recalculated, 'hybrid')

      const before = new Map(modeStates(live).map(row => [`${row.player_id}:${row.mode}`, row]))
      for (const [index, [id, mode, players]] of games.entries()) {
        await reportLive(live, id, mode, players, 500_000 + index * 100)
        await reportLive(recalculated, id, mode, players, 500_000 + index * 100)
      }
      // Other modes of the duel players keep their RP.
      for (const row of modeStates(live))
        if ([ids[3], ids[7]].includes(row.player_id as string) && row.mode !== 'duel' && row.mode !== 'ffa')
          expect(row).toEqual(before.get(`${row.player_id}:${row.mode}`)!)
      const newcomer = rows(
        live,
        `select seed_version, rating, hidden_mu, hidden_sigma, engine_state from public_rating_seeds where player_id='${ids[ids.length - 1]}' and mode='ffa'`,
      )[0]!
      const fresh = newPlayerSeedFields(ids[ids.length - 1]!, 'ffa', 'rp-v3')
      expect(newcomer).toEqual({
        seed_version: 'new-player-v1',
        rating: fresh.rating,
        hidden_mu: fresh.hiddenMu,
        hidden_sigma: fresh.hiddenSigma,
        engine_state: JSON.stringify(combinedModePrior()),
      })

      await changePolicy(recalculated, 'independent-modes')
      sameRows(modeStates(live), modeStates(recalculated))
      expect(overall(live).states).toEqual(overall(recalculated).states)
      expect(overall(live).events).toEqual(overall(recalculated).events)
      const engine = 'select player_id, mode, engine_state from season_rating_states order by player_id, mode'
      expect(rows(live, engine)).toEqual(rows(recalculated, engine))

      // Cancelling a duel replays the season from the saved chains.
      const cancel = await prepareSeasonReplay(
        live.db as unknown as Database,
        SYNTHETIC_SEASON_ID,
        { matchId: 'later-duel', cancel: true },
        500_500,
      )
      expect(cancel.matchIds).toContain('later-duel')
    } finally {
      live.sqlite.close()
      recalculated.sqlite.close()
    }
  }, 300_000)

  for (const kind of ['correct', 'cancel'] as const)
    for (const gameMode of ['1v1', '2v2'] as const)
      test(`a ${kind === 'correct' ? 'correction' : 'cancellation'} of a ${gameMode} game after the move back gives what it gives before it`, async () => {
        const after = cloneDatabase(season.sqlite)
        const before = cloneDatabase(season.sqlite)
        try {
          const reported = rows(
            after,
            `select m.id from matches m join season_match_reports r on r.match_id = m.id where m.game_mode = '${gameMode}' order by r.sequence`,
          )
          const matchId = reported[Math.floor(reported.length / 3)]!.id as string
          const edit = async (copy: Copy) => {
            const db = copy.db as unknown as Database
            const participants = (
              await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
            ).map(row => ({ ...row, placement: row.placement === 1 ? 2 : 1 }))
            const prepared = await prepareSeasonReplay(
              db,
              SYNTHETIC_SEASON_ID,
              kind === 'cancel' ? { matchId, cancel: true } : { matchId, participants },
              NOW + 1,
            )
            await runAtomicSeasonBatch(db, prepared.queries)
          }
          await changePolicy(after, 'hybrid')
          await changePolicy(after, 'independent-modes')
          await edit(after)
          await changePolicy(before, 'hybrid')
          await edit(before)
          await changePolicy(before, 'independent-modes')
          for (const sql of [
            'select player_id, mode, mu, sigma, public_rating, season_games, season_wins, evidence, engine_state from season_rating_states order by player_id, mode',
            'select player_id, mode, mu, sigma, public_rating, games_played, wins, effective_games from player_ratings order by player_id, mode',
            'select match_id, player_id, mode, rating_before_mu, rating_after_mu, public_rating_before, public_rating_after, public_sequence from player_rating_events order by match_id, player_id, mode',
            'select * from season_peak_division_ranks order by player_id',
          ])
            sameRows(rows(after, sql), rows(before, sql))
        } finally {
          after.sqlite.close()
          before.sqlite.close()
        }
      }, 300_000)
})

describe('mode seeds back on rp-v3', () => {
  const calibration = calibratePublicRatings({
    scope: 'duo',
    version: 'duo-test',
    sourceDigest: 'fixture',
    qualifiedHiddenScores: Array.from({ length: 101 }, (_, index) => index * 0.8),
  })
  const calibrations = new Map([[calibration.version, calibration]])
  const base = {
    seasonId: 's',
    playerId: '100000000000000001',
    mode: 'duo',
    rating: 1010,
    hiddenMu: 0.2,
    hiddenSigma: 0.3,
    sourceMu: 30,
    sourceSigma: 4,
    sourceHiddenScore: 27,
    effectiveAt: 0,
    lastPlayedAt: 1,
    sourceSeasonId: 'previous',
    formulaVersion: 'rp-v3-candidate',
    calibrationVersion: calibration.version,
    seedVersion: 'hybrid-v1-s8',
    closingTier: null,
    guardReason: null,
    evidence: { gamesPlayed: 3 },
    engineState: { d: 0.2, w: 0.09, e: 3 },
  }

  test('rebuilds the opening from the previous-season rating and keeps the hybrid state', () => {
    const seed = independentModeSeed(base, calibrations, 0.5)
    expect(seed).toMatchObject({
      seedVersion: 'opening-compression-v1',
      hiddenMu: 30,
      sourceMu: 30,
      engineState: base.engineState,
    })
    expect(seed.hiddenSigma).toBeCloseTo(4 + (25 / 3 - 4) / 2)
    expect(seed.rating).toBe(publicOpeningSeed({ qualified: true, hiddenScore: 27, calibration }).rating)
    expect(seed.rating).not.toBe(750)
    expect(independentModeSeed({ ...base, guardReason: 'unqualified' }, calibrations, 0.5).rating).toBe(750)
  })

  test('starts newcomers and seeds added for the hybrid opening as new players', () => {
    const fresh = newPlayerSeedFields(base.playerId, 'duo', 'rp-v3')
    const added = { ...base, hiddenMu: 0.2, sourceMu: 0.2, sourceSigma: 0.3, sourceHiddenScore: 0.2, evidence: {} }
    expect(independentModeSeed(added, calibrations, 0.5)).toEqual({ ...added, ...fresh })
    expect(
      independentModeSeed({ ...base, sourceSeasonId: null, seedVersion: 'new-player-v3' }, calibrations, 0.5),
    ).toEqual({
      ...base,
      sourceSeasonId: null,
      ...fresh,
    })
  })

  test('leaves the overall and Red Death seeds alone and refuses seeds that are not hybrid', () => {
    expect(independentModeSeed({ ...base, mode: 'global' }, calibrations, 0.5)).toEqual({ ...base, mode: 'global' })
    expect(() => independentModeSeed({ ...base, engineState: null }, calibrations, 0.5)).toThrow('not on the hybrid')
    expect(() => independentModeSeed({ ...base, seedVersion: 'opening-compression-v1' }, calibrations, 0.5)).toThrow()
    expect(() => independentModeSeed({ ...base, calibrationVersion: 'missing' }, calibrations, 0.5)).toThrow(
      'calibration',
    )
  })
})
