import type { Database } from '@civup/db'
import type { Database as SqliteDatabase } from 'bun:sqlite'
import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { matches, matchParticipants, players } from '@civup/db'
import { combinedRP } from '@civup/rating'
import { formatDisplayRatingChange, formatPublicRatingSnapshotChange } from '../../src/embeds/rating-change.ts'
import { buildLeaderboardModeSnapshotFromD1 } from '../../src/services/leaderboard/snapshot.ts'
import { hydrateModeRatingSnapshotsFromEvents } from '../../src/services/match/rating-events.ts'
import {
  prepareSeasonPolicyChange,
  prepareSeasonPolicyChangeStatements,
  prepareSeasonReplay,
  REPLAY_MATCH_PAGE,
} from '../../src/services/season/replay.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { cloneDatabase } from '../helpers/local-recalculation.ts'
import { buildSyntheticSeason, SYNTHETIC_PREVIOUS_SEASON_ID, SYNTHETIC_SEASON_ID } from '../helpers/synthetic-season.ts'

const NOW = 9_000_000
const OPTIONS = {
  duel: 24,
  duo: 10,
  squad: 6,
  ffa: 6,
  redDeath: 4,
  players: 48,
  seeded: 30,
  idle: 4,
  divisions: true,
} as const
type Copy = ReturnType<typeof cloneDatabase>

function setMaintenance(sqlite: SqliteDatabase, state: 'paused' | 'open') {
  sqlite.run('update rating_maintenance set state=?, generation=generation+1', [state])
}

/** Moves the season to the combined rank the way the cutover does: paused, recalculated, then open again. */
async function changePolicy(copy: Copy) {
  setMaintenance(copy.sqlite, 'paused')
  const prepared = await prepareSeasonPolicyChange(
    copy.db as unknown as Database,
    SYNTHETIC_SEASON_ID,
    { ratingPolicy: 'combined' },
    NOW,
  )
  await copy.db.batch(prepared.queries as never)
  setMaintenance(copy.sqlite, 'open')
  return prepared
}

interface LiveGame {
  id: string
  gameMode: '1v1' | '2v2' | '6v6' | 'ffa'
  /** Players in finishing order; team games list the winning team first. */
  ids: string[]
  permanentAlly?: boolean
  redDeath?: boolean
  imported?: boolean
}

/** Reports a game through the normal report path and returns how many statements its batch had. */
async function reportLive(copy: Copy, game: LiveGame, at: number) {
  const db = copy.db as unknown as Database
  const size = game.gameMode === 'ffa' ? 0 : game.ids.length / 2
  await db.insert(matches).values({
    id: game.id,
    seasonId: SYNTHETIC_SEASON_ID,
    gameMode: game.gameMode,
    isOld: game.imported ?? false,
    createdAt: at,
    status: 'active',
    draftData: JSON.stringify({
      completedAt: at + 1,
      permanentAlly: game.permanentAlly === true,
      ...(game.redDeath ? { redDeath: true } : {}),
    }),
  })
  await db.insert(matchParticipants).values(
    game.ids.map((playerId, index) => ({
      matchId: game.id,
      playerId,
      team: game.gameMode === 'ffa' ? (game.permanentAlly ? null : index) : index < size ? 0 : 1,
      placement:
        game.gameMode === 'ffa' ? (game.permanentAlly ? Math.floor(index / 2) + 1 : index + 1) : index < size ? 1 : 2,
    })),
  )
  const [match] = await db.select().from(matches).where(eq(matches.id, game.id))
  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, game.id))
  const prepared = await prepareSeasonReport(db, {
    match: match!,
    participants,
    acceptedAt: at + 1,
    now: at + 1,
    opponentTierByPlayerId: new Map(game.ids.map(playerId => [playerId, 'tier1'])),
  })
  await runAtomicSeasonBatch(db, prepared.queries)
  await db
    .update(matches)
    .set({ status: 'completed', completedAt: at + 1 })
    .where(eq(matches.id, game.id))
  return prepared.queries.length
}

const ignored: Record<string, string[]> = {
  player_rating_events: ['updated_at'],
  season_rating_states: ['updated_at', 'revision'],
  player_ratings: ['updated_at'],
  // The change cannot rewrite where a seed came from, so seeds made before it keep their old source.
  public_rating_seeds: ['source_mu', 'source_sigma', 'source_hidden_score'],
  season_rating_checkpoints: [],
  season_rating_configurations: [],
  season_peak_division_ranks: [],
  season_rank_proofs: [],
  division_rank_states: [
    'source_revision',
    'next_check_at',
    'applied_role_id',
    'pending',
    'retry_at',
    'last_error',
    'projection_pending',
    'pending_since',
  ],
}

/** Every rating table as sorted rows, without the columns that only record when a row was written. */
function ratingTables(sqlite: SqliteDatabase, only = Object.keys(ignored), acrossCopies = false) {
  const tierWins = /^(effective_?)?wins_?vs_?tier/i
  const dropTierWins = (row: Record<string, unknown>) =>
    acrossCopies ? Object.fromEntries(Object.entries(row).filter(([field]) => !tierWins.test(field))) : row
  return Object.fromEntries(
    only.map(table => {
      const rows = (sqlite.query(`select * from ${table}`).all() as Array<Record<string, unknown>>).map(row => {
        const kept = dropTierWins({ ...row })
        for (const column of ignored[table] ?? []) delete kept[column]
        if (acrossCopies && typeof kept.evidence === 'string')
          kept.evidence = dropTierWins(JSON.parse(kept.evidence) as Record<string, unknown>)
        if (table === 'season_rating_checkpoints') {
          const { updatedAt, ...summary } = JSON.parse(String(kept.summary)) as Record<string, unknown>
          // Readers parse the summary, so the order its fields were written in does not matter.
          kept.summary = Object.fromEntries(
            Object.entries(dropTierWins(summary)).toSorted(([a], [b]) => a.localeCompare(b)),
          )
        }
        return JSON.stringify(kept)
      })
      return [table, rows.toSorted()]
    }),
  )
}

const correctionTables = Object.keys(ignored).filter(table => table !== 'season_rank_proofs')

function participantsOf(copy: Copy, matchId: string) {
  return (copy.db as unknown as Database).select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
}

function seasonMatchIds(sqlite: SqliteDatabase) {
  return (
    sqlite
      .query('select match_id from season_match_reports where season_id=? order by sequence')
      .all(SYNTHETIC_SEASON_ID) as Array<{ match_id: string }>
  ).map(row => row.match_id)
}

describe('combined rank replay', () => {
  let season: Awaited<ReturnType<typeof buildSyntheticSeason>>
  beforeAll(async () => {
    season = await buildSyntheticSeason(OPTIONS)
  }, 300_000)
  afterAll(() => season.close())

  test('Squad cannot move Duo, including experience, idle time, imports and the next result', async () => {
    const mixed = cloneDatabase(season.sqlite)
    const only = cloneDatabase(season.sqlite)
    try {
      const ids = Array.from({ length: 12 }, (_, i) => `new-${i}`)
      const duo = { id: 'import', gameMode: '2v2' as const, ids: ids.slice(0, 4), imported: true }
      const state = (copy: Copy, mode: string) =>
        copy.sqlite.query('select * from season_rating_states where player_id=? and mode=?').get(ids[0]!, mode) as {
          mu: number
          sigma: number
          public_rating: number
          engine_state: string
        }
      for (const copy of [mixed, only]) {
        await changePolicy(copy)
        await (copy.db as unknown as Database)
          .insert(players)
          .values(ids.map(id => ({ id, displayName: id, createdAt: 0 })))
        await reportLive(copy, duo, 500_000)
      }
      const first = state(mixed, 'duo')
      expect(JSON.parse(first.engine_state)).toMatchObject({ k: 1, e: 0.5 })
      expect(first.public_rating).toBe(state(mixed, 'global').public_rating)
      await reportLive(mixed, { id: 'squad-other', gameMode: '6v6', ids }, 86_400_000)
      expect(state(mixed, 'duo')).toEqual(first)
      expect(state(mixed, 'global').public_rating).not.toBe(first.public_rating)
      for (const copy of [mixed, only]) await reportLive(copy, { ...duo, imported: false, id: 'duo-next' }, 172_800_000)
      const second = state(mixed, 'duo')
      const reference = state(only, 'global')
      expect([second.mu, second.sigma, second.public_rating]).toEqual([
        reference.mu,
        reference.sigma,
        reference.public_rating,
      ])
      expect(JSON.parse(second.engine_state)).toMatchObject({ k: 2, e: 1.5 })
      const db = mixed.db as unknown as Database
      const result = await hydrateModeRatingSnapshotsFromEvents(
        db,
        (await participantsOf(mixed, 'duo-next')).map(row => ({ ...row, gameMode: '2v2', draftData: null })),
      )
      const winner = result.find(row => row.playerId === ids[0])!
      expect(winner).toMatchObject({ publicRatingBefore: first.public_rating, publicRatingAfter: second.public_rating })
      expect(formatPublicRatingSnapshotChange(winner)).toBe(
        formatDisplayRatingChange(first.public_rating, second.public_rating),
      )
      const snapshot = await buildLeaderboardModeSnapshotFromD1(db, 'duo', 172_800_010)
      expect(snapshot.rows.find(row => row.playerId === ids[0])).toMatchObject({
        publicRating: second.public_rating,
        effectiveGames: 1.5,
      })
      expect(snapshot.skillsByPlayerId?.[ids[0]!]?.mean).toBe(state(mixed, 'global').mu)
      expect(snapshot.ratingRules).toBeUndefined()
      await prepareSeasonReplay(db, SYNTHETIC_SEASON_ID, undefined, 172_800_010)
      const cancel = await prepareSeasonReplay(
        db,
        SYNTHETIC_SEASON_ID,
        { matchId: 'squad-other', cancel: true },
        172_800_020,
      )
      await runAtomicSeasonBatch(db, cancel.queries)
      expect(state(mixed, 'duo')).toMatchObject({
        mu: second.mu,
        sigma: second.sigma,
        public_rating: second.public_rating,
      })
      expect(state(mixed, 'global').engine_state).toEqual(reference.engine_state)
      expect(JSON.parse(state(mixed, 'duo').engine_state)).toEqual(JSON.parse(state(only, 'duo').engine_state))
    } finally {
      mixed.sqlite.close()
      only.sqlite.close()
    }
  }, 300_000)

  test('games reported live after the change match a recalculation that includes them', async () => {
    const ids = season.ids
    const later: LiveGame[] = [
      { id: 'later-duel', gameMode: '1v1', ids: [ids[3]!, ids[7]!] },
      { id: 'later-squad', gameMode: '6v6', ids: ids.slice(10, 22) },
      { id: 'later-ffa', gameMode: 'ffa', ids: ids.slice(0, 6), permanentAlly: true },
      { id: 'later-plain-ffa', gameMode: 'ffa', ids: ids.slice(20, 26) },
      { id: 'later-red-death', gameMode: '1v1', ids: [ids[5]!, ids[2]!], redDeath: true },
      // A seeded player's first game of the season.
      { id: 'later-return', gameMode: '2v2', ids: [ids[OPTIONS.players]!, ids[1]!, ids[4]!, ids[9]!] },
    ]
    const live = cloneDatabase(season.sqlite)
    const recalculated = cloneDatabase(season.sqlite)
    try {
      await changePolicy(live)
      const sizes: number[] = []
      for (const [index, game] of later.entries()) sizes.push(await reportLive(live, game, 500_000 + index * 100))
      for (const [index, game] of later.entries()) await reportLive(recalculated, game, 500_000 + index * 100)
      await changePolicy(recalculated)
      // A 6v6 report fits one database batch.
      expect(Math.max(...sizes)).toBeLessThanOrEqual(400)
      // Each copy saved the opponents' ranks of its own reports, so wins against ranked opponents can differ.
      // The combined rank does not use them, and the replay below checks them against the live reports.
      // The recalculated copy reported the later games under the old rules first, which saved rank proofs and could
      // raise peaks; the change keeps both, and live reports under the combined rank write neither.
      const compared = correctionTables.filter(table => table !== 'season_peak_division_ranks')
      expect(ratingTables(live.sqlite, compared, true)).toEqual(ratingTables(recalculated.sqlite, compared, true))
      const peaks = (copy: Copy) =>
        new Map(
          (
            copy.sqlite.query('select player_id, minimum from season_peak_division_ranks').all() as Array<{
              player_id: string
              minimum: number
            }>
          ).map(row => [row.player_id, row.minimum]),
        )
      const recalculatedPeaks = peaks(recalculated)
      for (const [id, minimum] of peaks(live)) expect(recalculatedPeaks.get(id)).toBeGreaterThanOrEqual(minimum)
      // The season's own replay reproduces what the live reports saved.
      const replay = await prepareSeasonReplay(live.db as unknown as Database, SYNTHETIC_SEASON_ID, undefined, NOW + 1)
      const before = ratingTables(live.sqlite, ['player_rating_events', 'season_rating_states', 'player_ratings'])
      await live.db.batch(replay.queries as never)
      expect(ratingTables(live.sqlite, ['player_rating_events', 'season_rating_states', 'player_ratings'])).toEqual(
        before,
      )
    } finally {
      live.sqlite.close()
      recalculated.sqlite.close()
    }
  }, 300_000)

  test('a corrected result replays from its checkpoint and matches a recalculation of the corrected season', async () => {
    const corrected = cloneDatabase(season.sqlite)
    const recalculated = cloneDatabase(season.sqlite)
    try {
      const order = seasonMatchIds(season.sqlite)
      const duels = order.filter(
        id =>
          (season.sqlite.query('select game_mode from matches where id=?').get(id) as { game_mode: string })
            .game_mode === '1v1',
      )
      const matchId = duels[Math.floor(duels.length / 2)]!
      const swapped = async (copy: Copy) =>
        (await participantsOf(copy, matchId)).map(row => ({ ...row, placement: row.placement === 1 ? 2 : 1 }))

      await changePolicy(corrected)
      const proofs = ratingTables(corrected.sqlite, ['season_rank_proofs'])
      const correction = await prepareSeasonReplay(
        corrected.db as unknown as Database,
        SYNTHETIC_SEASON_ID,
        { matchId, participants: await swapped(corrected) },
        NOW + 1,
      )
      // Only the corrected game and later games of the players it affects are replayed.
      expect(correction.matchIds[0]).toBe(matchId)
      expect(correction.matchIds.length).toBeLessThan(order.length - order.indexOf(matchId))
      await runAtomicSeasonBatch(corrected.db as unknown as Database, correction.queries)
      // Rank proofs belong to the old rules; the combined rank never writes them.
      expect(ratingTables(corrected.sqlite, ['season_rank_proofs'])).toEqual(proofs)

      const legacy = await prepareSeasonReplay(
        recalculated.db as unknown as Database,
        SYNTHETIC_SEASON_ID,
        { matchId, participants: await swapped(recalculated) },
        NOW + 1,
      )
      await runAtomicSeasonBatch(recalculated.db as unknown as Database, legacy.queries)
      await changePolicy(recalculated)

      expect(ratingTables(corrected.sqlite, correctionTables)).toEqual(
        ratingTables(recalculated.sqlite, correctionTables),
      )
    } finally {
      corrected.sqlite.close()
      recalculated.sqlite.close()
    }
  }, 300_000)

  test('a substitute who is new to the season gets a new-player start in the correction', async () => {
    const corrected = cloneDatabase(season.sqlite)
    const recalculated = cloneDatabase(season.sqlite)
    try {
      const order = seasonMatchIds(season.sqlite)
      const matchId = order[Math.floor(order.length / 3)]!
      const substitute = 'player-substitute'
      const replaced = async (copy: Copy) =>
        (await participantsOf(copy, matchId))
          .toSorted((x, y) => x.playerId.localeCompare(y.playerId))
          .map((row, index) => (index === 0 ? { ...row, playerId: substitute, civId: null } : row))
      for (const copy of [corrected, recalculated])
        await (copy.db as unknown as Database)
          .insert(players)
          .values({ id: substitute, displayName: 'Substitute', createdAt: 0 })

      await changePolicy(corrected)
      await runAtomicSeasonBatch(
        corrected.db as unknown as Database,
        (
          await prepareSeasonReplay(
            corrected.db as unknown as Database,
            SYNTHETIC_SEASON_ID,
            { matchId, participants: await replaced(corrected) },
            NOW + 1,
          )
        ).queries,
      )
      await runAtomicSeasonBatch(
        recalculated.db as unknown as Database,
        (
          await prepareSeasonReplay(
            recalculated.db as unknown as Database,
            SYNTHETIC_SEASON_ID,
            { matchId, participants: await replaced(recalculated) },
            NOW + 1,
          )
        ).queries,
      )
      await changePolicy(recalculated)

      const seeds = corrected.sqlite
        .query('select mode, seed_version, engine_state from public_rating_seeds where player_id=? order by mode')
        .all(substitute) as Array<{ mode: string; seed_version: string; engine_state: string | null }>
      expect(seeds.length).toBeGreaterThanOrEqual(2)
      // The substitute starts from the prior in both chains.
      for (const seed of seeds) {
        expect(seed.seed_version).toBe('new-player-v3')
        expect(seed.engine_state).not.toBeNull()
      }
      expect(ratingTables(corrected.sqlite, correctionTables)).toEqual(
        ratingTables(recalculated.sqlite, correctionTables),
      )
    } finally {
      corrected.sqlite.close()
      recalculated.sqlite.close()
    }
  }, 300_000)

  test('players with no games keep their division, peaks never drop, and Red Death leaves the combined rank alone', async () => {
    const copy = cloneDatabase(season.sqlite)
    try {
      const divisions = () =>
        new Map(
          (copy.sqlite.query('select * from division_rank_states').all() as Array<Record<string, unknown>>).map(row => [
            String(row.player_id),
            row,
          ]),
        )
      const peaks = () =>
        new Map(
          (
            copy.sqlite
              .query('select player_id, minimum from season_peak_division_ranks where season_id=?')
              .all(SYNTHETIC_SEASON_ID) as Array<{ player_id: string; minimum: number }>
          ).map(row => [row.player_id, row.minimum]),
        )
      const divisionsBefore = divisions()
      const peaksBefore = peaks()
      const played = new Set(
        (
          copy.sqlite
            .query(
              "select distinct player_id from player_rating_events where season_id=? and mode not in ('global','red-death')",
            )
            .all(SYNTHETIC_SEASON_ID) as Array<{ player_id: string }>
        ).map(row => row.player_id),
      )
      const idle = season.ids.filter(id => !played.has(id) && divisionsBefore.has(id))
      expect(idle.length).toBeGreaterThan(0)

      const prepared = await changePolicy(copy)
      const divisionsAfter = divisions()
      for (const id of idle) expect(divisionsAfter.get(id)).toEqual(divisionsBefore.get(id))
      for (const id of played) {
        const result = JSON.parse(String(divisionsAfter.get(id)!.result_json)) as {
          playerId: string
          policyVersion: string
        }
        expect(result).toMatchObject({ playerId: id, policyVersion: 'combined-v1' })
      }
      const peaksAfter = peaks()
      for (const [id, minimum] of peaksBefore) expect(peaksAfter.get(id)).toBeGreaterThanOrEqual(minimum)
      expect(prepared.peaks.dropped + prepared.peaks.raised + prepared.peaks.unchanged).toBeGreaterThan(0)
      expect(copy.sqlite.query('select count(*) as n from season_rank_proofs').get()).toEqual(
        season.sqlite.query('select count(*) as n from season_rank_proofs').get(),
      )

      // Red Death keeps its own rules and never writes the shared rating.
      const policies = Object.fromEntries(
        (
          copy.sqlite
            .query('select mode, rating_policy from season_rating_configurations where season_id=?')
            .all(SYNTHETIC_SEASON_ID) as Array<{ mode: string; rating_policy: string }>
        ).map(row => [row.mode, row.rating_policy]),
      )
      expect(policies).toEqual({
        'global': 'shared-v1',
        'duel': 'shared-v1',
        'duo': 'shared-v1',
        'squad': 'shared-v1',
        'ffa': 'shared-v1',
        'red-death': 'rp-v3',
      })
      const redDeath = copy.sqlite
        .query(
          "select e.mode from player_rating_events e join matches m on m.id=e.match_id where e.season_id=? and m.draft_data like '%redDeath%'",
        )
        .all(SYNTHETIC_SEASON_ID) as Array<{ mode: string }>
      expect(redDeath.length).toBe(OPTIONS.redDeath * 2)
      expect(redDeath.every(row => row.mode === 'red-death')).toBe(true)
      expect(
        copy.sqlite
          .query("select count(*) as n from season_rating_states where mode='red-death' and engine_state is not null")
          .get(),
      ).toEqual({ n: 0 })
    } finally {
      copy.sqlite.close()
    }
  }, 300_000)

  test('a returning player missing a mode seed gets one from the previous season', async () => {
    const copy = cloneDatabase(season.sqlite)
    try {
      const candidate = copy.sqlite
        .query(
          `select distinct e.player_id from player_rating_events e
           where e.season_id=? and e.mode='duo'
             and not exists (select 1 from player_rating_events s where s.season_id=? and s.player_id=e.player_id and s.mode='duo')
           order by e.player_id limit 1`,
        )
        .get(SYNTHETIC_PREVIOUS_SEASON_ID, SYNTHETIC_SEASON_ID) as { player_id: string } | null
      expect(candidate).not.toBeNull()
      const id = candidate!.player_id
      // A seed the season never wrote, as for a player who joined a mode only in the previous season.
      const trigger = copy.sqlite
        .query(
          "select name, sql from sqlite_master where type='trigger' and tbl_name='public_rating_seeds' and sql like '%DELETE%'",
        )
        .all() as Array<{ name: string; sql: string }>
      for (const row of trigger) copy.sqlite.run(`drop trigger ${row.name}`)
      for (const table of ['public_rating_seeds', 'season_rating_states'])
        copy.sqlite.run(`delete from ${table} where season_id=? and player_id=? and mode='duo'`, [
          SYNTHETIC_SEASON_ID,
          id,
        ])
      copy.sqlite.run("delete from player_ratings where player_id=? and mode='duo'", [id])
      for (const row of trigger) copy.sqlite.run(row.sql)

      await changePolicy(copy)
      // The missing seed opens from the previous season's Duo games.
      const seed = copy.sqlite
        .query(
          "select seed_version, rating, engine_state from public_rating_seeds where season_id=? and player_id=? and mode='duo'",
        )
        .get(SYNTHETIC_SEASON_ID, id) as { seed_version: string; rating: number; engine_state: string | null } | null
      const state = JSON.parse(seed!.engine_state!)
      expect(state.k).toBeGreaterThan(0)
      expect(seed).toMatchObject({ seed_version: 'shared-v1-s8', rating: combinedRP(state) })
      expect(
        copy.sqlite
          .query("select count(*) as n from season_rating_states where season_id=? and player_id=? and mode='duo'")
          .get(SYNTHETIC_SEASON_ID, id),
      ).toEqual({ n: 1 })
    } finally {
      copy.sqlite.close()
    }
  }, 300_000)
  test('a Red Death correction leaves the combined rank, divisions and rank proofs alone', async () => {
    const copy = cloneDatabase(season.sqlite)
    try {
      await changePolicy(copy)
      const db = copy.db as unknown as Database
      const played = new Set(
        (
          copy.sqlite
            .query(
              "select distinct player_id from player_rating_events where season_id=? and mode not in ('global','red-death')",
            )
            .all(SYNTHETIC_SEASON_ID) as Array<{ player_id: string }>
        ).map(row => row.player_id),
      )
      const divisionIds = new Set(
        (copy.sqlite.query('select player_id from division_rank_states').all() as Array<{ player_id: string }>).map(
          row => row.player_id,
        ),
      )
      const idle = season.ids.filter(id => !played.has(id) && divisionIds.has(id))
      const active = season.ids.find(id => played.has(id) && divisionIds.has(id))!
      expect(idle.length).toBeGreaterThanOrEqual(2)
      const proofs = () => copy.sqlite.query('select count(*) as n from season_rank_proofs').get()
      const proofsBefore = proofs()
      await reportLive(copy, { id: 'rd-first', gameMode: '1v1', ids: [idle[0]!, idle[1]!], redDeath: true }, 600_000)
      await reportLive(copy, { id: 'rd-second', gameMode: '1v1', ids: [idle[1]!, active], redDeath: true }, 600_100)
      // Under the combined rank a live Red Death report keeps no rank proof either.
      expect(proofs()).toEqual(proofsBefore)

      const combinedRows = () => ({
        states: copy.sqlite
          .query("select * from season_rating_states where mode<>'red-death' order by player_id, mode")
          .all(),
        live: copy.sqlite.query("select * from player_ratings where mode<>'red-death' order by player_id, mode").all(),
        seeds: copy.sqlite
          .query("select * from public_rating_seeds where mode<>'red-death' order by player_id, mode")
          .all(),
        divisions: copy.sqlite.query('select * from division_rank_states order by player_id').all(),
        peaks: copy.sqlite.query('select * from season_peak_division_ranks order by player_id').all(),
      })
      const before = combinedRows()
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, SYNTHETIC_SEASON_ID, { matchId: 'rd-first', cancel: true }, 700_000)).queries,
      )
      expect(combinedRows()).toEqual(before)
      expect(proofs()).toEqual(proofsBefore)
      const redDeathGames = (id: string) =>
        (
          copy.sqlite
            .query(
              "select season_games from season_rating_states where season_id=? and player_id=? and mode='red-death'",
            )
            .get(SYNTHETIC_SEASON_ID, id) as { season_games: number }
        ).season_games
      expect([idle[0]!, idle[1]!, active].map(redDeathGames)).toEqual([0, 1, 1])
      expect(
        copy.sqlite.query("select count(*) as n from player_rating_events where match_id='rd-first'").get(),
      ).toEqual({ n: 0 })

      // A substitute in a Red Death game gets only a Red Death start.
      const substitute = 'player-red-death-substitute'
      await db.insert(players).values({ id: substitute, displayName: 'Substitute', createdAt: 0 })
      const replaced = (await participantsOf(copy, 'rd-second')).map(row =>
        row.playerId === active ? { ...row, playerId: substitute, civId: null } : row,
      )
      const beforeSubstitute = combinedRows()
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, SYNTHETIC_SEASON_ID, { matchId: 'rd-second', participants: replaced }, 700_100))
          .queries,
      )
      expect(
        copy.sqlite.query('select mode from public_rating_seeds where player_id=? order by mode').all(substitute),
      ).toEqual([{ mode: 'red-death' }])
      const after = combinedRows()
      expect(after.states).toEqual(beforeSubstitute.states)
      expect(after.live).toEqual(beforeSubstitute.live)
      expect(after.divisions).toEqual(beforeSubstitute.divisions)
      expect(after.peaks).toEqual(beforeSubstitute.peaks)
      expect(proofs()).toEqual(proofsBefore)
    } finally {
      copy.sqlite.close()
    }
  }, 300_000)

  test('a correction that leaves a player with no games this season keeps their saved division', async () => {
    const copy = cloneDatabase(season.sqlite)
    try {
      await changePolicy(copy)
      const db = copy.db as unknown as Database
      const played = new Set(
        (
          copy.sqlite
            .query("select distinct player_id from player_rating_events where season_id=? and mode<>'red-death'")
            .all(SYNTHETIC_SEASON_ID) as Array<{ player_id: string }>
        ).map(row => row.player_id),
      )
      const idle = season.ids.filter(
        id => !played.has(id) && copy.sqlite.query('select 1 from division_rank_states where player_id=?').get(id),
      )
      expect(idle.length).toBeGreaterThanOrEqual(2)
      await reportLive(copy, { id: 'only-duel', gameMode: '1v1', ids: [idle[0]!, idle[1]!] }, 600_000)
      const division = (id: string) =>
        copy.sqlite.query('select result_json, desired_role_id from division_rank_states where player_id=?').get(id)
      const saved = idle.slice(0, 2).map(division)
      await runAtomicSeasonBatch(
        db,
        (await prepareSeasonReplay(db, SYNTHETIC_SEASON_ID, { matchId: 'only-duel', cancel: true }, 700_000)).queries,
      )
      expect(
        copy.sqlite
          .query("select season_games from season_rating_states where season_id=? and player_id=? and mode='global'")
          .get(SYNTHETIC_SEASON_ID, idle[0]!),
      ).toEqual({ season_games: 0 })
      expect(idle.slice(0, 2).map(division)).toEqual(saved)
    } finally {
      copy.sqlite.close()
    }
  }, 300_000)
  test('reading the season in small pages prepares the same recalculation', async () => {
    const copy = cloneDatabase(season.sqlite)
    const size = REPLAY_MATCH_PAGE.size
    try {
      setMaintenance(copy.sqlite, 'paused')
      const prepare = () =>
        prepareSeasonPolicyChangeStatements(
          copy.db as unknown as Database,
          SYNTHETIC_SEASON_ID,
          { ratingPolicy: 'combined' },
          NOW,
        )
      const whole = await prepare()
      REPLAY_MATCH_PAGE.size = 7
      const paged = await prepare()
      expect(paged.queries.length).toBeGreaterThan(0)
      expect(paged).toEqual(whole)
    } finally {
      REPLAY_MATCH_PAGE.size = size
      copy.sqlite.close()
    }
  }, 300_000)
})
