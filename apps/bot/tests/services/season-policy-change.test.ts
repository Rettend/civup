import type { Database } from '@civup/db'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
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
  calculateTeamRatings,
  calibratePublicRatings,
  DEFAULT_MU,
  DEFAULT_SIGMA,
  newcomerRating,
  PUBLIC_RATING_FORMULA_VERSION,
} from '@civup/rating'
import { prepareSeasonReplay } from '../../src/services/season/replay.ts'
import { prepareSeasonReport, runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { createTestDatabase, restoreRetiredRatingPolicy, runTestBatch } from '../helpers/test-env.ts'

const SCOPES = ['global', 'duel', 'duo', 'ffa']
const DUEL_PLAYERS = Array.from({ length: 20 }, (_, index) => `d${String(index).padStart(2, '0')}`)
const EVIDENCE = {
  gamesPlayed: 20,
  wins: 10,
  effectiveGames: 20,
  importedGames: 0,
  winsVsTier1: 0,
  winsVsTier2Plus: 0,
  effectiveWinsVsTier1: 0,
  effectiveWinsVsTier2Plus: 0,
}

interface OpeningSeed {
  playerId: string
  rating: number
  mu: number
  sigma: number
  version: string
  evidence: Record<string, number>
  scopes?: string[]
}

async function setup(policy: 'rp-v3' | 'rp-v4', offsets: Record<string, number> = {}) {
  const fixture = await createTestDatabase()
  await restoreRetiredRatingPolicy(fixture.sqlite)
  const db = new Proxy(fixture.db, {
    get(target, property) {
      if (property === 'batch') {
        return async (queries: unknown[]) => runTestBatch(fixture.sqlite, queries)
      }
      const value = Reflect.get(target, property)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as Database
  await db
    .insert(players)
    .values([...DUEL_PLAYERS, 'idle', 'solo-a', 'solo-b'].map(id => ({ id, displayName: id, createdAt: 0 })))
  await db.insert(seasons).values({
    id: 's9',
    seasonNumber: 9,
    name: 'Test season',
    startsAt: 1000,
    active: true,
    ratingSystem: 'rp',
    isolatedRatingsEnabled: true,
  })
  for (const scope of SCOPES) {
    const calibration = calibratePublicRatings({
      scope,
      version: `test-${scope}`,
      sourceDigest: 'fixture',
      qualifiedHiddenScores: Array.from({ length: 101 }, (_, index) => index),
    })
    await db.insert(publicRatingCalibrations).values({ ...calibration, calibration, createdAt: 1000 })
    await db.insert(seasonRatingConfigurations).values({
      seasonId: 's9',
      mode: scope,
      formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
      calibrationVersion: calibration.version,
      ratingPolicy: policy,
      publicRatingOffset: offsets[scope] ?? 0,
    })
  }

  /** Inserts a seed row with the season state and live rating a cutover would have written for it. */
  async function seedFromRow(seed: typeof publicRatingSeeds.$inferInsert) {
    await db.insert(publicRatingSeeds).values(seed)
    const evidence = seed.evidence ?? {}
    await db.insert(seasonRatingStates).values({
      seasonId: 's9',
      playerId: seed.playerId,
      mode: seed.mode,
      mu: seed.hiddenMu,
      sigma: seed.hiddenSigma,
      publicRating: seed.rating,
      evidence,
      lastPlayedAt: seed.lastPlayedAt,
      updatedAt: 1000,
    })
    await db.insert(playerRatings).values({
      playerId: seed.playerId,
      mode: seed.mode,
      mu: seed.hiddenMu,
      sigma: seed.hiddenSigma,
      publicRating: seed.rating,
      ...Object.fromEntries(Object.keys(EVIDENCE).map(key => [key, 0])),
      ...evidence,
      lastPlayedAt: seed.lastPlayedAt,
      updatedAt: 1000,
    })
  }

  async function seedOpening(seed: OpeningSeed) {
    for (const mode of seed.scopes ?? ['duel', 'global'])
      await seedFromRow({
        seasonId: 's9',
        playerId: seed.playerId,
        mode,
        rating: seed.rating,
        hiddenMu: seed.mu,
        hiddenSigma: seed.sigma,
        sourceMu: seed.mu,
        sourceSigma: seed.sigma,
        sourceHiddenScore: seed.mu - 0.75 * seed.sigma,
        effectiveAt: 1000,
        lastPlayedAt: seed.evidence.gamesPlayed ? 500 : null,
        formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
        calibrationVersion: `test-${mode}`,
        seedVersion: seed.version,
        evidence: seed.evidence,
      })
  }

  let sequence = 0
  /** Players listed first win; a team game takes the first half as the winning team. */
  async function play(id: string, gameMode: '1v1' | '2v2' | 'ffa', ids: string[]) {
    const at = 1000 + ++sequence * 100
    await db.insert(matches).values({
      id,
      seasonId: 's9',
      gameMode,
      createdAt: at,
      status: 'active',
      draftData: JSON.stringify({ completedAt: at + 1, permanentAlly: false }),
    })
    await db.insert(matchParticipants).values(
      ids.map((playerId, index) => ({
        matchId: id,
        playerId,
        team: gameMode === '2v2' ? (index < ids.length / 2 ? 0 : 1) : index,
        placement: gameMode === '2v2' ? (index < ids.length / 2 ? 1 : 2) : index + 1,
      })),
    )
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
          opponentTierByPlayerId: new Map(ids.map(playerId => [playerId, 'tier1'])),
        })
      ).queries,
    )
    await db
      .update(matches)
      .set({ status: 'completed', completedAt: at + 1 })
      .where(eq(matches.id, id))
  }

  /** Six rounds of duels in which every player plays twice per round, then some duo and FFA games. */
  async function playSeason() {
    for (let round = 1; round <= 6; round++)
      for (let index = 0; index < 20; index++) {
        const first = DUEL_PLAYERS[index]!
        const second = DUEL_PLAYERS[(index + round) % 20]!
        const upset = (index + round) % 4 === 0
        const strongFirst = index < (index + round) % 20
        await play(`duel-${round}-${index}`, '1v1', strongFirst !== upset ? [first, second] : [second, first])
      }
    for (let game = 0; game < 5; game++) {
      const group = [0, 1, 2, 3].map(offset => DUEL_PLAYERS[(game * 2 + offset) % 8]!)
      await play(`duo-${game}`, '2v2', game % 2 ? group.toReversed() : group)
    }
    for (let game = 0; game < 3; game++)
      await play(
        `ffa-${game}`,
        'ffa',
        [8, 9, 10, 11].map(offset => DUEL_PLAYERS[(offset + game) % 12]!),
      )
  }

  function tables() {
    return [
      'matches',
      'match_participants',
      'season_match_reports',
      'player_rating_events',
      'public_rating_seeds',
      'season_rating_configurations',
      'season_rating_states',
      'season_rank_proofs',
      'player_ratings',
      'season_rating_checkpoints',
    ].map(table => fixture.sqlite.query(`select * from ${table} order by 1, 2, 3`).all())
  }
  return { db, sqlite: fixture.sqlite, seedFromRow, seedOpening, play, playSeason, tables }
}

const numbers = (value: unknown): unknown =>
  typeof value === 'number'
    ? Math.round(value * 1e8) / 1e8
    : Array.isArray(value)
      ? value.map(numbers)
      : value && typeof value === 'object'
        ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, numbers(item)]))
        : value

function comparableEvents(rows: Array<typeof playerRatingEvents.$inferSelect>) {
  return rows
    .map(({ updatedAt, ...row }) => row)
    .sort((a, b) => `${a.matchId}:${a.playerId}:${a.mode}`.localeCompare(`${b.matchId}:${b.playerId}:${b.mode}`))
}

describe('live reports under rp-v4', () => {
  test('a duo game uses team-size luck, new players start at 17 with 750 RP, and the scope offset moves the target', async () => {
    const plain = await setup('rp-v4')
    const raised = await setup('rp-v4', { duo: 300, global: 300 })
    try {
      for (const fixture of [plain, raised]) await fixture.play('duo', '2v2', ['d00', 'd01', 'd02', 'd03'])
      const events = await plain.db.select().from(playerRatingEvents)
      const duo = events.filter(event => event.mode === 'duo')
      expect(duo).toHaveLength(4)
      for (const event of duo) {
        expect(event.ratingBeforeMu).toBe(17)
        expect(event.publicRatingBefore).toBe(750)
        expect(event.publicFormulaVersion).toBe(PUBLIC_RATING_FORMULA_VERSION)
      }
      const expected = calculateTeamRatings(
        [
          { players: ['d00', 'd01'].map(id => ({ ...newcomerRating(id, 'duo', 'rp-v4'), gamesPlayed: 0 })) },
          { players: ['d02', 'd03'].map(id => ({ ...newcomerRating(id, 'duo', 'rp-v4'), gamesPlayed: 0 })) },
        ],
        { policy: 'rp-v4' },
      )
      for (const update of expected) {
        const event = duo.find(row => row.playerId === update.playerId)!
        expect(event.ratingAfterMu).toBeCloseTo(update.after.mu, 10)
        expect(event.ratingAfterSigma).toBeCloseTo(update.after.sigma, 10)
      }
      const seeds = await plain.db.select().from(publicRatingSeeds)
      expect(seeds).toHaveLength(8)
      for (const seed of seeds) {
        expect(seed).toMatchObject({
          seedVersion: 'new-player-v2',
          hiddenMu: 17,
          sourceMu: 17,
          sourceHiddenScore: 17 - 0.75 * DEFAULT_SIGMA,
          rating: 750,
        })
      }
      const winner = (fixture: typeof plain) =>
        fixture.db
          .select()
          .from(playerRatingEvents)
          .then(rows => rows.find(row => row.mode === 'duo' && row.playerId === 'd00')!.publicRatingAfter!)
      expect(await winner(raised)).toBeGreaterThan(await winner(plain))
      // New players never take the offset, so they all start from 750 RP in the raised scope too.
      expect((await raised.db.select().from(publicRatingSeeds)).every(seed => seed.rating === 750)).toBe(true)
    } finally {
      plain.sqlite.close()
      raised.sqlite.close()
    }
  })

  test('FFA new players keep the default rating and the rp-v4 seed version', async () => {
    const fixture = await setup('rp-v4')
    try {
      await fixture.play('ffa', 'ffa', ['d00', 'd01', 'd02', 'd03'])
      const ffa = (await fixture.db.select().from(playerRatingEvents)).filter(event => event.mode === 'ffa')
      expect(ffa.every(event => event.ratingBeforeMu === DEFAULT_MU)).toBe(true)
      const seeds = (await fixture.db.select().from(publicRatingSeeds)).filter(seed => seed.mode === 'ffa')
      expect(seeds.every(seed => seed.seedVersion === 'new-player-v2' && seed.hiddenMu === DEFAULT_MU)).toBe(true)
    } finally {
      fixture.sqlite.close()
    }
  })

  test('a correction on an rp-v4 season reproduces its recorded events', async () => {
    const fixture = await setup('rp-v4', { duel: 25, global: 25 })
    try {
      for (let game = 0; game < 4; game++)
        await fixture.play(`g${game}`, '1v1', [DUEL_PLAYERS[game]!, DUEL_PLAYERS[game + 1]!])
      await fixture.play('d', '2v2', ['d00', 'd01', 'd02', 'd03'])
      const before = comparableEvents(await fixture.db.select().from(playerRatingEvents))
      const replay = await prepareSeasonReplay(fixture.db, 's9', undefined, 5000)
      await runAtomicSeasonBatch(fixture.db, replay.queries)
      expect(numbers(comparableEvents(await fixture.db.select().from(playerRatingEvents)))).toEqual(numbers(before))
      await runAtomicSeasonBatch(
        fixture.db,
        (await prepareSeasonReplay(fixture.db, 's9', { matchId: 'g1', cancel: true }, 5000)).queries,
      )
      expect((await fixture.db.select().from(playerRatingEvents)).some(event => event.matchId === 'g1')).toBe(false)
    } finally {
      fixture.sqlite.close()
    }
  })
})
