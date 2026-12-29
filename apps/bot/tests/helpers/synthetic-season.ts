import type { Database } from '@civup/db'
import type { PublicRatingCalibration } from '@civup/rating'
import type { Database as SqliteDatabase } from 'bun:sqlite'
import { eq } from 'drizzle-orm'
import {
  divisionRankPolicies,
  matches,
  matchParticipants,
  playerRatingEvents,
  playerRatings,
  players,
  publicRatingCalibrations,
  publicRatingSeeds,
  seasonRatingConfigurations,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import {
  calibratePublicRatings,
  publicOpeningSeed,
  seasonReset,
  DEFAULT_MU,
  DEFAULT_SIGMA,
  OVERALL_RANK_POLICY_VERSION,
  PUBLIC_RATING_BANDS,
  PUBLIC_RATING_FORMULA_VERSION,
} from '@civup/rating'
import { prepareAtomicDivisionUpdates } from '../../src/services/ranked/atomic-divisions.ts'
import { newPlayerSeedFields } from '../../src/services/season/rating-rules.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { createTestDatabase, runTestBatch } from './test-env.ts'

export const SYNTHETIC_SEASON_ID = 'season-synthetic'
export const SYNTHETIC_PREVIOUS_SEASON_ID = 'season-synthetic-previous'
export const SYNTHETIC_GUILD_ID = 'guild-synthetic'
export const SYNTHETIC_SCOPES = ['global', 'duel', 'duo', 'squad'] as const
export const SYNTHETIC_ROLES = {
  unranked: '100000000000000900',
  byMinimum: Object.fromEntries(
    PUBLIC_RATING_BANDS.map((band, index) => [band.minimum, `1000000000000009${String(10 + index).padStart(2, '0')}`]),
  ) as Record<string, string>,
}
export const SYNTHETIC_EVIDENCE = {
  gamesPlayed: 20,
  wins: 10,
  effectiveGames: 20,
  importedGames: 0,
  winsVsTier1: 0,
  winsVsTier2Plus: 0,
  effectiveWinsVsTier1: 0,
  effectiveWinsVsTier2Plus: 0,
}

export function batchingDatabase(db: Database, sqlite: SqliteDatabase) {
  return new Proxy(db, {
    get(target, property) {
      if (property === 'batch') return async (queries: unknown[]) => runTestBatch(sqlite, queries)

      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as Database
}

/** With CIVUP_TEST_MEMORY=1, prints the memory in use at each phase of a long test. */
export function logMemory(label: string) {
  if (process.env.CIVUP_TEST_MEMORY)
    console.error(
      `MEMORY ${label} rss=${Math.round(process.memoryUsage.rss() / 1048576)}MB heap=${Math.round(process.memoryUsage().heapUsed / 1048576)}MB`,
    )
}

const cache = new WeakMap<SqliteDatabase, Map<string, ReturnType<SqliteDatabase['prepare']>>>()

function runCompiled(sqlite: SqliteDatabase, queries: unknown[]) {
  let statements = cache.get(sqlite)
  if (!statements) cache.set(sqlite, (statements = new Map()))
  sqlite.exec('BEGIN')
  try {
    for (const query of queries) {
      const compiled = (query as { toSQL(): { sql: string; params: unknown[] } }).toSQL()
      let statement = statements.get(compiled.sql)
      if (!statement) {
        // A few hundred statement shapes cover a season; anything beyond that is released instead of piling up.
        if (statements.size >= 300) {
          for (const old of statements.values()) old.finalize()
          statements.clear()
        }
        statements.set(compiled.sql, (statement = sqlite.prepare(compiled.sql)))
      }
      statement.run(...(compiled.params.map(value => (typeof value === 'boolean' ? Number(value) : value)) as never[]))
    }
    sqlite.exec('COMMIT')
  } catch (error) {
    sqlite.exec('ROLLBACK')
    throw error
  }
}

export interface SyntheticSeasonOptions {
  duel: number
  duo: number
  /** Split evenly between 4v4, 5v5 and 6v6. */
  squad: number
  players: number
  /** Players with an opening seed from earlier play, in every scope. */
  seeded: number
  /** Extra returning players with an opening seed who never play a game this season. */
  idle: number
  /** Add an active division policy and calculated division states. */
  divisions?: boolean
  /** Played under this policy (default rp-v3). */
  policy?: 'rp-v3' | 'rp-v4'
  /** Games of the previous season between seeded players, which open the combined rank (default: one per seeded player). */
  previous?: number
  /** Six-player FFA games; every other one is played with permanent allies. */
  ffa?: number
  /** Red Death 1v1 games. */
  redDeath?: number
  /** Seed returning players by the season opening rule and newcomers as new players, as a real season opens. */
  openingRule?: boolean
}

/** Small deterministic generator, so a synthetic season is identical on every run. */
function generator(seed: number) {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 4294967296
  }
}

export const syntheticPlayerId = (index: number) => `player-${String(index).padStart(5, '0')}`

/**
 * Builds an active public season in local SQLite from the real migrations: every game is reported through the
 * normal report path under the chosen policy, so recorded events, checkpoints and summaries are consistent.
 */
export async function buildSyntheticSeason(options: SyntheticSeasonOptions) {
  const fixture = await createTestDatabase()
  const { sqlite } = fixture
  sqlite.exec('update public_rating_decay_policies set enabled_at=9000000000000')
  const db = batchingDatabase(fixture.db, sqlite)
  const policy = options.policy ?? 'rp-v3'
  const random = generator(20260101)
  const ids = Array.from({ length: options.players + options.idle }, (_, index) => syntheticPlayerId(index))
  for (let offset = 0; offset < ids.length; offset += 400) {
    await db
      .insert(players)
      .values(ids.slice(offset, offset + 400).map(id => ({ id, displayName: `Synthetic ${id}`, createdAt: 0 })))
  }
  await db.insert(seasons).values({
    id: SYNTHETIC_SEASON_ID,
    seasonNumber: 9,
    name: 'Synthetic season',
    startsAt: 1000,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
    publicReadsEnabled: true,
  })
  // A season has settings for every scope, whether or not it has games there.
  const configuredScopes = [...SYNTHETIC_SCOPES, 'ffa', 'red-death']
  const calibrations = new Map<string, PublicRatingCalibration>()
  for (const scope of configuredScopes) {
    const calibration = calibratePublicRatings({
      scope,
      version: `synthetic-${scope}`,
      sourceDigest: 'fixture',
      qualifiedHiddenScores: Array.from({ length: 101 }, (_, index) => index * 0.8),
    })
    calibrations.set(scope, calibration)
    await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 1000 })
    await db.insert(seasonRatingConfigurations).values({
      seasonId: SYNTHETIC_SEASON_ID,
      mode: scope,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: calibration.version,
      ratingPolicy: policy,
      publicRatingOffset: 0,
    })
  }

  async function seed(
    playerId: string,
    mode: string,
    sourceRating: number,
    sourceMu: number,
    sourceSigma: number,
    played: boolean,
  ) {
    const evidence = played ? SYNTHETIC_EVIDENCE : {}
    const sourceSeasonId = played && previousGames ? SYNTHETIC_PREVIOUS_SEASON_ID : null
    const sourceHiddenScore = sourceMu - 0.75 * sourceSigma
    let rating = sourceRating
    let mu = sourceMu
    let sigma = sourceSigma
    let seedVersion = 'opening-compression-v1'
    if (options.openingRule && sourceSeasonId) {
      const hidden = seasonReset(sourceMu, sourceSigma, 0.5)
      rating = publicOpeningSeed({
        qualified: true,
        hiddenScore: sourceHiddenScore,
        calibration: calibrations.get(mode)!,
      }).rating
      mu = hidden.mu
      sigma = hidden.sigma
    } else if (options.openingRule) {
      const fresh = newPlayerSeedFields(playerId, mode, 'rp-v3')
      rating = fresh.rating
      mu = fresh.hiddenMu
      sigma = fresh.hiddenSigma
      seedVersion = fresh.seedVersion
    }
    await db.insert(publicRatingSeeds).values({
      seasonId: SYNTHETIC_SEASON_ID,
      playerId,
      mode,
      rating,
      hiddenMu: mu,
      hiddenSigma: sigma,
      sourceMu: options.openingRule && !sourceSeasonId ? mu : sourceMu,
      sourceSigma: options.openingRule && !sourceSeasonId ? sigma : sourceSigma,
      sourceHiddenScore: options.openingRule && !sourceSeasonId ? mu - 0.75 * sigma : sourceHiddenScore,
      effectiveAt: 1000,
      lastPlayedAt: played ? 500 : null,
      sourceSeasonId,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: `synthetic-${mode}`,
      seedVersion,
      evidence,
    })
    await db.insert(seasonRatingStates).values({
      seasonId: SYNTHETIC_SEASON_ID,
      playerId,
      mode,
      mu,
      sigma,
      publicRating: rating,
      evidence,
      lastPlayedAt: played ? 500 : null,
      updatedAt: 1000,
    })
    await db.insert(playerRatings).values({
      playerId,
      mode,
      mu,
      sigma,
      publicRating: rating,
      ...Object.fromEntries(Object.keys(SYNTHETIC_EVIDENCE).map(key => [key, 0])),
      ...evidence,
      lastPlayedAt: played ? 500 : null,
      updatedAt: 1000,
    })
  }

  const skill = ids.map(() => (random() + random() + random() - 1.5) * 2)
  // The previous season: completed games of seeded players with their mode rating events, which is all the
  // combined rank's opening reads. Its own ratings are not kept.
  const previousGames = options.seeded > 1 ? (options.previous ?? options.seeded) : 0
  if (previousGames) {
    await db.insert(seasons).values({
      id: SYNTHETIC_PREVIOUS_SEASON_ID,
      seasonNumber: 8,
      name: 'Synthetic previous season',
      startsAt: -2_000_000,
      endsAt: 999,
      active: false,
      ratingSystem: 'rp',
    })
    const sizes = [1, 2, 4] as const
    const modes = { 1: ['1v1', 'duel'], 2: ['2v2', 'duo'], 4: ['4v4', 'squad'] } as const
    for (let game = 0; game < previousGames; game++) {
      const size = sizes[game % 3]!
      if (options.seeded < size * 2) continue
      const [gameMode, mode] = modes[size]
      const at = -1_000_000 + game * 100
      const id = `previous-${String(game).padStart(5, '0')}`
      const chosen = new Set<number>()
      while (chosen.size < size * 2) chosen.add(Math.floor(random() * options.seeded))
      const list = [...chosen]
      const aWins = random() < 0.5
      await db.insert(matches).values({
        id,
        seasonId: SYNTHETIC_PREVIOUS_SEASON_ID,
        gameMode,
        createdAt: at,
        status: 'completed',
        completedAt: at,
      })
      const rows = list.map((index, position) => {
        const team = position < size ? 0 : 1
        return {
          matchId: id,
          playerId: ids[index]!,
          team: size === 1 ? position : team,
          placement: (team === 0) === aWins ? 1 : 2,
        }
      })
      await db.insert(matchParticipants).values(rows)
      await db.insert(playerRatingEvents).values(
        rows.flatMap(row =>
          [mode, 'global'].map(scope => ({
            matchId: id,
            playerId: row.playerId,
            mode: scope,
            gameMode,
            ratingBeforeMu: DEFAULT_MU,
            ratingBeforeSigma: DEFAULT_SIGMA,
            ratingAfterMu: DEFAULT_MU,
            ratingAfterSigma: DEFAULT_SIGMA,
            winsDelta: row.placement === 1 ? 1 : 0,
            matchCreatedAt: at,
            matchCompletedAt: at,
            updatedAt: at,
            seasonId: SYNTHETIC_PREVIOUS_SEASON_ID,
          })),
        ),
      )
    }
  }
  // Returning players come with a seed from earlier play, including the ones who never play this season.
  const returning = (index: number) => index < options.seeded || index >= options.players
  for (let index = 0; index < ids.length; index++) {
    if (returning(index)) {
      const mu = DEFAULT_MU + skill[index]! * 3.5
      const sigma = 5 + random() * 2
      const rating = Math.max(0, Math.round(900 + skill[index]! * 220))
      for (const scope of SYNTHETIC_SCOPES) await seed(ids[index]!, scope, rating, mu, sigma, true)
    } else {
      // Newcomers start fresh.
      for (const scope of SYNTHETIC_SCOPES) await seed(ids[index]!, scope, 850, DEFAULT_MU, DEFAULT_SIGMA, false)
    }
  }

  if (options.divisions) {
    await db.insert(divisionRankPolicies).values({
      guildId: SYNTHETIC_GUILD_ID,
      seasonId: SYNTHETIC_SEASON_ID,
      version: OVERALL_RANK_POLICY_VERSION,
      phase: 'active',
      updatedAt: 1000,
      memberScanComplete: true,
      nextMemberScanAt: 9_000_000_000_000,
      configJson: JSON.stringify({
        preparation: {
          version: 1,
          guildId: SYNTHETIC_GUILD_ID,
          sourceRoleIds: [],
          unrankedRoleId: SYNTHETIC_ROLES.unranked,
          roleIdsByMinimum: SYNTHETIC_ROLES.byMinimum,
          pendingCreate: null,
          status: 'prepared',
        },
      }),
    })
  }

  let sequence = 0
  const weights = ids.slice(0, options.players).map(() => 0.3 + random() * random() * 3)
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  const pick = (count: number) => {
    const chosen = new Set<number>()
    while (chosen.size < count) {
      let target = random() * total
      let index = 0
      while (index < weights.length - 1 && target > weights[index]!) target -= weights[index++]!
      chosen.add(index)
    }
    return [...chosen]
  }
  const games: Array<{ gameMode: string; size: number; ffa?: 'plain' | 'allies'; redDeath?: boolean }> = []
  const squadModes = ['4v4', '5v5', '6v6'] as const
  for (let game = 0; game < options.duel; game++) games.push({ gameMode: '1v1', size: 1 })
  for (let game = 0; game < options.duo; game++) games.push({ gameMode: '2v2', size: 2 })
  for (let game = 0; game < options.squad; game++) {
    const gameMode = squadModes[game % 3]!
    games.push({ gameMode, size: Number(gameMode[0]) })
  }
  for (let game = 0; game < (options.ffa ?? 0); game++)
    games.push({ gameMode: 'ffa', size: 3, ffa: game % 2 ? 'allies' : 'plain' })
  for (let game = 0; game < (options.redDeath ?? 0); game++) games.push({ gameMode: '1v1', size: 1, redDeath: true })
  for (let index = games.length - 1; index > 0; index--) {
    const other = Math.floor(random() * (index + 1))
    ;[games[index], games[other]] = [games[other]!, games[index]!]
  }

  logMemory('build start')
  for (const game of games) {
    if (sequence % 100 === 0) logMemory(`build match ${sequence}`)
    const at = 1000 + ++sequence * 100
    const id = `match-${String(sequence).padStart(5, '0')}`
    const chosen = pick(game.size * 2)
    await db.insert(matches).values({
      id,
      seasonId: SYNTHETIC_SEASON_ID,
      gameMode: game.gameMode,
      createdAt: at,
      status: 'active',
      draftData: JSON.stringify({
        completedAt: at + 1,
        permanentAlly: game.ffa === 'allies',
        ...(game.redDeath ? { redDeath: true } : {}),
      }),
    })
    if (game.ffa) {
      // Seats finish by skill plus luck; permanent allies are the pairs of seats next to each other and share a place.
      const allies = game.ffa === 'allies'
      const units = allies ? [0, 1, 2].map(pair => chosen.slice(pair * 2, pair * 2 + 2)) : chosen.map(index => [index])
      const order = units
        .map(unit => ({
          unit,
          score: unit.reduce((sum, index) => sum + skill[index]!, 0) / unit.length + random() * 2,
        }))
        .toSorted((a, b) => b.score - a.score)
      await db.insert(matchParticipants).values(
        order.flatMap(({ unit }, place) =>
          unit.map(index => ({
            matchId: id,
            playerId: ids[index]!,
            team: allies ? null : chosen.indexOf(index),
            placement: place + 1,
          })),
        ),
      )
    } else {
      const strengthA = chosen.slice(0, game.size).reduce((sum, index) => sum + skill[index]!, 0)
      const strengthB = chosen.slice(game.size).reduce((sum, index) => sum + skill[index]!, 0)
      const aWins = random() < 1 / (1 + Math.exp(-(strengthA - strengthB) / game.size))
      await db.insert(matchParticipants).values(
        chosen.map((index, position) => {
          const team = position < game.size ? 0 : 1
          return {
            matchId: id,
            playerId: ids[index]!,
            team: game.size === 1 ? position : team,
            placement: (team === 0) === aWins ? 1 : 2,
          }
        }),
      )
    }
    const [match] = await db.select().from(matches).where(eq(matches.id, id))
    const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
    const prepared = await prepareSeasonReport(db, {
      match: match!,
      participants,
      acceptedAt: at + 1,
      now: at + 1,
      opponentTierByPlayerId: new Map(chosen.map(index => [ids[index]!, 'tier1'])),
    })
    // Compiled statements run straight on SQLite: about three times faster than going through the ORM for every query.
    runCompiled(sqlite, prepared.queries)
    await db
      .update(matches)
      .set({ status: 'completed', completedAt: at + 1 })
      .where(eq(matches.id, id))
  }

  logMemory('build matches done')
  if (options.divisions) {
    // Calculate every player's division the way a recalculation does, then record the roles as already applied.
    const ratings = await db.select().from(playerRatings)
    const prepared = await prepareAtomicDivisionUpdates(db, {
      seasonId: SYNTHETIC_SEASON_ID,
      now: 2000,
      ratings: ratings.map(row => ({
        playerId: row.playerId,
        mode: row.mode,
        publicRating: row.publicRating,
        publicDecay: row.publicDecay,
        effectiveGames: row.effectiveGames,
      })),
    })
    runCompiled(sqlite, [...prepared.guards, ...prepared.updates])
    sqlite.exec(
      `update division_rank_states set applied_role_id = desired_role_id, pending = 0, pending_since = null, projection_pending = 0 where rowid % 5 != 0`,
    )
  }

  const count = (table: string) => (sqlite.query(`select count(*) as n from ${table}`).get() as { n: number }).n
  return {
    db,
    sqlite,
    ids,
    matches: games.length,
    events: count('player_rating_events'),
    close: () => sqlite.close(),
  }
}
/**
 * The same season, kept as a SQLite file in the system temp folder: building thousands of games takes minutes.
 * The file is named after the options and this file's content, so it is rebuilt when either changes.
 * Delete the folder "civup-synthetic-seasons" in the temp directory to reclaim the space.
 */
export async function cachedSyntheticSeason(options: SyntheticSeasonOptions) {
  const { mkdir, readFile, writeFile } = await import('node:fs/promises')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { Database: Sqlite } = await import('bun:sqlite')
  const { drizzle } = await import('drizzle-orm/bun-sqlite')
  const { schema } = await import('@civup/db')
  // A cached season is only reused with the same migrations, so a new trigger or column rebuilds it.
  const { migrationFiles, migrationSql } = await import('./migrations.ts')
  const migrations = (
    await Promise.all((await migrationFiles()).map(async file => file + (await migrationSql(file))))
  ).join('')
  const hash = Bun.hash(JSON.stringify(options) + (await Bun.file(import.meta.path).text()) + migrations).toString(36)
  const directory = join(tmpdir(), 'civup-synthetic-seasons')
  const path = join(directory, `season-${hash}.sqlite`)
  let bytes: Uint8Array | null = null
  try {
    bytes = await readFile(path)
  } catch {
    bytes = null
  }
  if (!bytes) {
    const built = await buildSyntheticSeason(options)
    await mkdir(directory, { recursive: true })
    await writeFile(path, built.sqlite.serialize())
    return built
  }
  const sqlite = Sqlite.deserialize(bytes)
  sqlite.run('PRAGMA foreign_keys = ON')
  const db = batchingDatabase(drizzle(sqlite, { schema }) as unknown as Database, sqlite)
  const count = (table: string) => (sqlite.query(`select count(*) as n from ${table}`).get() as { n: number }).n
  return {
    db,
    sqlite,
    ids: Array.from({ length: options.players + options.idle }, (_, index) => syntheticPlayerId(index)),
    matches: count('season_match_reports'),
    events: count('player_rating_events'),
    close: () => sqlite.close(),
  }
}

/** Reports one more 1v1 game through the normal report path, as a player would during the season. */
export async function reportSyntheticDuel(
  season: { db: Database },
  id: string,
  winner: string,
  loser: string,
  at = 900_000,
  redDeath = false,
) {
  const { db } = season
  await db.insert(matches).values({
    id,
    seasonId: SYNTHETIC_SEASON_ID,
    gameMode: '1v1',
    createdAt: at,
    status: 'active',
    draftData: JSON.stringify({ completedAt: at + 1, permanentAlly: false, ...(redDeath ? { redDeath: true } : {}) }),
  })
  await db.insert(matchParticipants).values([
    { matchId: id, playerId: winner, team: 0, placement: 1 },
    { matchId: id, playerId: loser, team: 1, placement: 2 },
  ])
  const [match] = await db.select().from(matches).where(eq(matches.id, id))
  const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, id))
  await runAtomicSeasonBatch(
    db,
    (
      await prepareSeasonReport(db, {
        match: match!,
        participants,
        acceptedAt: at + 1,
        now: at + 1,
        opponentTierByPlayerId: new Map([winner, loser].map(player => [player, 'tier1'])),
      })
    ).queries,
  )
}
