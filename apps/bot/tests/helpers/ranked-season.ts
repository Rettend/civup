import type { Database } from '@civup/db'
import type { Database as SqliteDatabase } from 'bun:sqlite'
import { eq } from 'drizzle-orm'
import {
  createDb,
  divisionRankPolicies,
  divisionRankStates,
  matches,
  matchParticipants,
  publicRatingCalibrations,
  seasonRatingConfigurations,
  seasons,
} from '@civup/db'
import { calibratePublicRatings, PUBLIC_RATING_BANDS, PUBLIC_RATING_FORMULA_VERSION } from '@civup/rating'
import { CUTOVER_SCOPES } from '../../src/services/season/cutover.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { createSqliteD1Database } from './d1.ts'
import { openingPlayers, prepareSeasonCutover } from './season-cutover.ts'
import { createTestDatabase, createTestKv } from './test-env.ts'

export const SEASON_START = 1000

/** A running RP season "s9" with a rating configuration for every scope, so ranked games can be reported. */
export async function insertRunningRpSeason(db: Database) {
  await db.insert(seasons).values({
    id: 's9',
    name: 'Season 9',
    seasonNumber: 9,
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
  })
  for (const scope of CUTOVER_SCOPES) {
    const calibration = calibratePublicRatings({
      version: `test-${scope}`,
      scope,
      sourceDigest: 'fixture',
      qualifiedHiddenScores: Array.from({ length: 101 }, (_, i) => i),
    })
    await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 0 })
    await db.insert(seasonRatingConfigurations).values({
      seasonId: 's9',
      mode: scope,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: calibration.version,
      ratingPolicy: 'rp-v3',
    })
  }
}

/**
 * A database with a finished legacy season "s1" and a running ranked season "s2" (opened by the reviewed cutover),
 * eight synthetic players and open rating maintenance.
 */
export async function createRankedSeasonFixture(options: { players?: number; sqlite?: SqliteDatabase } = {}) {
  const sqlite = options.sqlite ?? (await createTestDatabase()).sqlite
  const d1 = createSqliteD1Database(sqlite)
  const db: Database = createDb(d1)
  const kv = createTestKv()
  const count = options.players ?? 8
  sqlite.exec(
    "UPDATE rating_maintenance SET state = 'paused', generation = 1; INSERT INTO seasons(id, season_number, name, starts_at, soft_reset, active) VALUES('s1', 1, 'Season 1', 0, 0, 1)",
  )
  for (let index = 0; index < count; index++) {
    sqlite
      .prepare('INSERT INTO players(id, display_name, created_at) VALUES (?, ?, 0)')
      .run(`p${index}`, `Player ${index}`)
    for (const mode of CUTOVER_SCOPES)
      sqlite
        .prepare(
          'INSERT INTO player_ratings(player_id, mode, mu, sigma, games_played, wins, effective_games, last_played_at) VALUES (?, ?, ?, 3, 40, 20, 40, 100)',
        )
        .run(`p${index}`, mode, 10 + index * 4)
  }
  const source = {
    generation: 1,
    season: sqlite.prepare('SELECT * FROM seasons').get() as any,
    ratings: sqlite.prepare('SELECT * FROM player_ratings ORDER BY player_id, mode').all() as any[],
    closingTiers: {},
  }
  const players = openingPlayers(source)
  const plan = prepareSeasonCutover(source, {
    seasonId: 's2',
    seasonNumber: 2,
    name: 'Season 2',
    cutoff: SEASON_START,
    resetFactor: 0.5,
    sourceDigest: 'snapshot',
    calibrations: CUTOVER_SCOPES.map(scope =>
      calibratePublicRatings({
        version: `s2-${scope}-v1`,
        scope,
        sourceDigest: 'snapshot',
        qualifiedHiddenScores: players.filter(row => row.mode === scope).map(row => row.hiddenScore),
      }),
    ),
  })
  sqlite.exec('BEGIN')
  for (const statement of plan.statements) sqlite.exec(statement)
  sqlite.exec('COMMIT')
  sqlite.exec(
    "UPDATE seasons SET public_reads_enabled = 1 WHERE id = 's2'; UPDATE rating_maintenance SET state = 'open', generation = 2",
  )

  /** Plays one game between two players in the running season, reported at `acceptedAt`. */
  async function reportGame(
    matchId: string,
    winner: string,
    loser: string,
    createdAt: number,
    acceptedAt: number,
    seasonId = 's2',
  ) {
    await db.insert(matches).values({ id: matchId, gameMode: '1v1', status: 'active', createdAt, seasonId })
    await db.insert(matchParticipants).values([
      { matchId, playerId: winner, team: 0, placement: 1 },
      { matchId, playerId: loser, team: 1, placement: 2 },
    ])
    const [match] = await db.select().from(matches).where(eq(matches.id, matchId))
    const participants = await db.select().from(matchParticipants).where(eq(matchParticipants.matchId, matchId))
    const prepared = await prepareSeasonReport(db, {
      match: match!,
      participants,
      acceptedAt,
      now: acceptedAt,
      opponentTierByPlayerId: new Map(),
    })
    await runAtomicSeasonBatch(db, prepared.queries)
  }

  return { sqlite, d1, db, kv, plan, reportGame, close: () => sqlite.close() }
}
export const DIVISION_SOURCE_ROLE_IDS = [
  '100000000000000001',
  '100000000000000002',
  '100000000000000003',
  '100000000000000004',
  '100000000000000005',
]
export const DIVISION_UNRANKED_ROLE_ID = '100000000000000006'

/** An active division policy for "guild" on the given season, with saved results for p0, p1 and p5. */
export async function addDivisionPolicy(
  f: Pick<Awaited<ReturnType<typeof createRankedSeasonFixture>>, 'db'>,
  seasonId = 's2',
) {
  await f.db.insert(divisionRankPolicies).values({
    guildId: 'guild',
    seasonId,
    version: 'best-mode-one-division-v2',
    phase: 'active',
    configJson: JSON.stringify({
      config: {
        tiers: DIVISION_SOURCE_ROLE_IDS.map(roleId => ({ roleId, label: null, color: null })),
        unrankedRoleId: DIVISION_UNRANKED_ROLE_ID,
      },
      preparation: {
        version: 1,
        guildId: 'guild',
        sourceRoleIds: DIVISION_SOURCE_ROLE_IDS,
        unrankedRoleId: DIVISION_UNRANKED_ROLE_ID,
        pendingCreate: null,
        status: 'prepared',
        roleIdsByMinimum: Object.fromEntries(
          PUBLIC_RATING_BANDS.map((band, index) => [
            band.minimum,
            `2000000000000000${index.toString().padStart(2, '0')}`,
          ]),
        ),
      },
    }),
    updatedAt: 0,
  })
  const result = (minimum: number, tier: string) => JSON.stringify({ band: { minimum, tier }, sourceMode: 'duel' })
  await f.db.insert(divisionRankStates).values([
    {
      guildId: 'guild',
      playerId: 'p0',
      sourceRevision: 3,
      resultJson: result(1200, 'tier2'),
      nextCheckAt: 1e15,
      appliedRoleId: 'role-a',
    },
    { guildId: 'guild', playerId: 'p1', sourceRevision: 3, resultJson: result(900, 'tier3'), nextCheckAt: 1e15 },
    { guildId: 'guild', playerId: 'p5', sourceRevision: 3, resultJson: result(1500, 'tier1'), nextCheckAt: 1e15 },
  ])
}
