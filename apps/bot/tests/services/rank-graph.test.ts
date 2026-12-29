import type { RankedRoleConfig } from '../../src/services/ranked/roles.ts'
import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import {
  matches,
  playerRatingEvents,
  playerRatings,
  players,
  publicRatingCalibrations,
  publicRatingSeeds,
  seasonRatingCheckpoints,
  seasonRatingStates,
  seasons,
} from '@civup/db'
import { displayRating, PUBLIC_RATING_BANDS } from '@civup/rating'
import { buildRankCommandImages } from '../../src/commands/rank.ts'
import { lobbyResultEmbed } from '../../src/embeds/match.ts'
import { hydrateParticipantRowsForRatingEvents } from '../../src/services/match/report.ts'
import {
  buildRankGraphImageData,
  buildRankGraphModeImageData,
  getRankBandColor,
  RankGraphError,
  renderRankGraphSvg,
} from '../../src/services/player/rank-graph.ts'
import { loadRatingHistoryEvents, readPublicRatingHistory } from '../../src/services/player/rating-history.ts'
import { RANKED_ROLE_DISPLAY_KEY_PREFIX } from '../../src/services/ranked/role-display.ts'
import { setRankedRoleCurrentRoles } from '../../src/services/ranked/roles.ts'
import { refreshHistoricalStandings } from '../../src/services/season/standings.ts'
import { useCombinedRating } from '../helpers/combined-season.ts'
import { usePlacementRating } from '../helpers/placement-rating.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

const NOW = 1_700_000_000_000
const HERO_ID = '100010000000000099'

describe('rank graph image', () => {
  test('overall selects modes in order from completed history, including sparse FFA and small windows', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await seedPlayer(db, HERO_ID, 'Graph Hero')
      for (const mode of ['ffa', 'squad', 'duo', 'duel'] as const)
        await seedRatingEvents(db, HERO_ID, mode, mode === 'squad' ? 4 : 5)
      // An unfinished game and inflated summary must not qualify Squad.
      await seedRatingEvents(db, HERO_ID, 'squad', 1, { prefix: 'unfinished', status: 'cancelled' })
      await db.insert(playerRatings).values({ playerId: HERO_ID, mode: 'squad', gamesPlayed: 100 })
      const data = await buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 2 })
      expect(data.map(graph => graph.scope)).toEqual(['duel', 'duo', 'ffa'])
      expect(data.map(graph => graph.player.games)).toEqual([2, 2, 2])
      expect(data.every(graph => graph.player.points.length === 3)).toBe(true)
      const explicit = await buildRankGraphImageData(db, kv, 'guild-1', HERO_ID, { scope: 'squad', gameLimit: 20 })
      expect(explicit.player.games).toBe(4)
      const avatarUrl = 'https://cdn.discordapp.com/avatars/player/avatar.png'
      await db.update(players).set({ avatarUrl }).where(eq(players.id, HERO_ID))
      const originalFetch = globalThis.fetch
      let avatarFetches = 0
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (String(input) !== avatarUrl) return originalFetch(input, init)
        avatarFetches++
        return new Response(null, { status: 404 })
      }) as typeof fetch
      try {
        const result = await buildRankCommandImages(db, kv, 'guild-1', HERO_ID, { scope: 'overall', gameLimit: 2 })
        expect('images' in result ? result.images.map(image => image.filename) : []).toEqual([
          'rank-duel-2.png',
          'rank-duo-2.png',
          'rank-ffa-2.png',
        ])
        expect('images' in result && result.images.every(image => isPng(image.data))).toBe(true)
        expect(avatarFetches).toBe(1)
      } finally {
        globalThis.fetch = originalFetch
      }
      await seedRatingEvents(db, HERO_ID, 'squad', 1, { prefix: 'qualifying-squad' })
      const allModes = await buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 2 })
      expect(allModes.map(graph => graph.scope)).toEqual(['duel', 'duo', 'squad', 'ffa'])
    } finally {
      sqlite.close()
    }
  })

  test('overall eligibility and points use only the selected season, not lifetime summaries', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await seedPlayer(db, HERO_ID, 'Graph Hero')
      await db.insert(seasons).values([
        { id: 'old', seasonNumber: 1, name: 'Season 1', startsAt: 0, active: false },
        { id: 'current', seasonNumber: 2, name: 'Season 2', startsAt: NOW, active: true },
      ])
      await seedRatingEvents(db, HERO_ID, 'duel', 5, { seasonId: 'old', prefix: 'old-duel' })
      await seedRatingEvents(db, HERO_ID, 'duel', 4, { seasonId: 'current', prefix: 'new-duel' })
      await seedRatingEvents(db, HERO_ID, 'ffa', 5, { seasonId: 'current', prefix: 'new-ffa' })
      await db.insert(playerRatings).values({ playerId: HERO_ID, mode: 'duel', gamesPlayed: 100 })
      await refreshHistoricalStandings(db)
      const current = await buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 20 })
      expect(current.map(graph => graph.scope)).toEqual(['ffa'])
      expect(current[0]!.player.games).toBe(5)
      const old = await buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 2, season: 1 })
      expect(old.map(graph => graph.scope)).toEqual(['duel'])
      expect(old[0]!.seasonLabel).toBe('Season 1')
      expect(old[0]!.player.games).toBe(2)
    } finally {
      sqlite.close()
    }
  })

  test('overall excludes RP opening seeds without games while explicit mode keeps its opening rating', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await seedPlayer(db, HERO_ID, 'Graph Hero')
      await db.insert(seasons).values({
        id: 'rp',
        seasonNumber: 3,
        name: 'Season 3',
        startsAt: NOW,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
      })
      await db.insert(publicRatingCalibrations).values({
        version: 'test-calibration',
        scope: 'duel',
        sourceDigest: 'synthetic',
        createdAt: NOW,
        calibration: {
          version: 'test-calibration',
          scope: 'duel',
          sourceDigest: 'synthetic',
          population: 1,
          anchors: [],
        },
      })
      await db.insert(publicRatingSeeds).values({
        seasonId: 'rp',
        playerId: HERO_ID,
        mode: 'duel',
        rating: 1200,
        hiddenMu: 25,
        hiddenSigma: 6,
        sourceMu: 25,
        sourceSigma: 6,
        sourceHiddenScore: 19,
        effectiveAt: NOW,
        formulaVersion: 'test-formula',
        calibrationVersion: 'test-calibration',
        seedVersion: 'test-seed',
        evidence: { gamesPlayed: 100 },
      })
      expect(await buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 20 })).toEqual([])
      const explicit = await buildRankGraphImageData(db, kv, 'guild-1', HERO_ID, { scope: 'duel', gameLimit: 20 })
      expect(explicit.player.points).toEqual([{ x: 0, rating: 1200 }])
      await seedRatingEvents(db, HERO_ID, 'duel', 5, { seasonId: 'rp', prefix: 'rp-duel' })
      for (let index = 0; index < 5; index++) {
        await db
          .update(playerRatingEvents)
          .set({
            publicSequence: index + 1,
            publicRatingBefore: 1200 + index * 10 - (index >= 2 ? 20 : 0),
            publicRatingAfter: 1210 + index * 10 - (index >= 2 ? 20 : 0),
            publicDecayDelta: index === 2 ? -20 : 0,
            publicFormulaVersion: 'test-formula',
            publicCalibrationVersion: 'test-calibration',
          })
          .where(eq(playerRatingEvents.matchId, `rank-graph-rp-duel-${index}`))
      }
      const played = await buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 20 })
      expect(played.map(graph => graph.scope)).toEqual(['duel'])
      expect(played[0]!.player.points.map(point => point.rating)).toEqual([1200, 1210, 1220, 1200, 1210, 1220, 1230])
      await db.insert(seasonRatingStates).values({
        seasonId: 'rp',
        playerId: HERO_ID,
        mode: 'duel',
        mu: 25,
        sigma: 6,
        publicRating: 1230,
        evidence: { gamesPlayed: 5, effectiveGames: 3.5 },
        updatedAt: NOW,
      })
      expect(await buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 20 })).toEqual([])
      const unqualified = await buildRankGraphImageData(db, kv, 'guild-1', HERO_ID, { scope: 'duel', gameLimit: 20 })
      expect(unqualified.player.games).toBe(5)
      await db.update(seasonRatingStates).set({ evidence: { gamesPlayed: 5, effectiveGames: 4 } })
      await usePlacementRating(db, 'rp', ['duel'])
      const graph = () => buildRankGraphImageData(db, kv, 'guild-1', HERO_ID, { scope: 'duel', gameLimit: 2 })
      expect((await graph()).player.points).toEqual([])
      await db.update(seasonRatingStates).set({ seasonGames: 1, evidence: { effectiveGames: 31 } })
      const first = await buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 2 })
      expect(first.map(data => data.scope)).toEqual(['duel'])
      const svg = await renderRankGraphSvg(first[0]!)
      expect(svg).toContain('1230 RP')
      expect(svg).not.toContain('Unranked')
      expect(svg).not.toContain('Not enough games this season.')
      expect(svg).not.toContain('Provisional')
      await db
        .update(seasons)
        .set({ active: false, endsAt: NOW + 1000 })
        .where(eq(seasons.id, 'rp'))
      expect((await graph()).player.modeRankLabel).toBeUndefined()
      await db.update(seasons).set({ active: true, endsAt: null }).where(eq(seasons.id, 'rp'))
      await db.update(seasonRatingStates).set({ seasonGames: 5, evidence: { effectiveGames: 9.5 } })
      expect(await renderRankGraphSvg(await graph())).not.toContain('Provisional')
      await db.update(seasonRatingStates).set({ evidence: { effectiveGames: 10 } })
      expect(await renderRankGraphSvg(await graph())).not.toContain('Provisional')
      await db.insert(seasonRatingCheckpoints).values(
        [3, 4].map(index => ({
          seasonId: 'rp',
          playerId: HERO_ID,
          mode: 'duel',
          sequence: index + 1,
          matchId: `rank-graph-rp-duel-${index}`,
          summary: JSON.stringify({ effectiveGames: index + 6 }),
        })),
      )
      const result = async (index: number) => {
        const participants = await hydrateParticipantRowsForRatingEvents(db, { gameMode: '1v1', draftData: null }, [
          {
            matchId: `rank-graph-rp-duel-${index}`,
            playerId: HERO_ID,
            team: null,
            placement: 1,
            civId: null,
            ratingBeforeMu: null,
            ratingBeforeSigma: null,
            ratingAfterMu: null,
            ratingAfterSigma: null,
          },
        ])
        return JSON.stringify(lobbyResultEmbed('1v1', participants).toJSON())
      }
      expect(await result(3)).not.toContain('Provisional')
      expect(await result(4)).not.toContain('Provisional')
      const [season] = await db.select().from(seasons).where(eq(seasons.id, 'rp'))
      const history = await readPublicRatingHistory(
        db,
        season!,
        HERO_ID,
        'duel',
        await loadRatingHistoryEvents(db, HERO_ID, 'duel', 3, 'rp', true),
      )
      // Inactivity decay belongs to the gap before a match, not to the match's own change.
      expect(history.start).toBe(1220)
      expect(history.entries.map(entry => [entry.decay, entry.change, entry.rating])).toEqual([
        [-20, 10, 1210],
        [0, 10, 1220],
        [0, 10, 1230],
      ])
      await db
        .update(playerRatingEvents)
        .set({ publicRatingAfter: null })
        .where(eq(playerRatingEvents.matchId, 'rank-graph-rp-duel-4'))
      await expect(buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 20 })).rejects.toThrow(
        'Rating history is incomplete for this season.',
      )
      await db.update(seasons).set({ publicReadsEnabled: false }).where(eq(seasons.id, 'rp'))
      await expect(buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 20 })).rejects.toThrow(
        'Ratings for this season are not ready to display yet.',
      )
      await expect(buildRankGraphModeImageData(db, kv, 'guild-1', HERO_ID, { gameLimit: 20 })).rejects.toBeInstanceOf(
        RankGraphError,
      )
    } finally {
      sqlite.close()
    }
  })
  test('combined seasons draw mode history through changes from other modes instead of failing', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await seedPlayer(db, HERO_ID, 'Graph Hero')
      await db.insert(seasons).values({
        id: 'rp',
        seasonNumber: 3,
        name: 'Season 3',
        startsAt: NOW,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
      })
      await db.insert(publicRatingCalibrations).values({
        version: 'test-calibration',
        scope: 'duel',
        sourceDigest: 'synthetic',
        createdAt: NOW,
        calibration: {
          version: 'test-calibration',
          scope: 'duel',
          sourceDigest: 'synthetic',
          population: 1,
          anchors: [],
        },
      })
      await db.insert(publicRatingSeeds).values({
        seasonId: 'rp',
        playerId: HERO_ID,
        mode: 'duel',
        rating: 1200,
        hiddenMu: 25,
        hiddenSigma: 6,
        sourceMu: 25,
        sourceSigma: 6,
        sourceHiddenScore: 19,
        effectiveAt: NOW,
        formulaVersion: 'test-formula',
        calibrationVersion: 'test-calibration',
        seedVersion: 'test-seed',
        evidence: { gamesPlayed: 100 },
      })
      await seedRatingEvents(db, HERO_ID, 'duel', 3, { seasonId: 'rp', prefix: 'rp-duel' })
      const chain = [
        [1200, 1210],
        [1225, 1235],
        [1230, 1240],
      ] as const
      for (const [index, [before, after]] of chain.entries()) {
        await db
          .update(playerRatingEvents)
          .set({
            publicSequence: index + 1,
            publicRatingBefore: before,
            publicRatingAfter: after,
            publicDecayDelta: 0,
            publicFormulaVersion: 'test-formula',
            publicCalibrationVersion: 'test-calibration',
          })
          .where(eq(playerRatingEvents.matchId, `rank-graph-rp-duel-${index}`))
      }
      await expect(
        buildRankGraphImageData(db, kv, 'guild-1', HERO_ID, { scope: 'duel', gameLimit: 20 }),
      ).rejects.toThrow('Rating history is incomplete for this season.')
      await useCombinedRating(db, 'rp', ['duel'])
      const graph = await buildRankGraphImageData(db, kv, 'guild-1', HERO_ID, { scope: 'duel', gameLimit: 20 })
      expect(graph.player.points).toEqual([
        { x: 0, rating: 1200 },
        { x: 1, rating: 1210 },
        { x: 2, rating: 1235 },
        { x: 3, rating: 1240 },
      ])
      expect(graph.player.games).toBe(3)
    } finally {
      sqlite.close()
    }
  })
  test('closed-season graph bands use saved legacy standings, not live RP, and retain numeric labels without bands', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await seedConfiguredRoles(kv)
      await seedModeRatings(db, 'ffa', 20)
      await db.insert(seasons).values({ id: 's8', seasonNumber: 8, name: 'Season 8', startsAt: 0, endsAt: NOW + 1 })
      const rows = await db.select().from(playerRatings)
      await db.insert(seasonRatingStates).values(
        rows.map(row => ({
          seasonId: 's8',
          playerId: row.playerId,
          mode: row.mode,
          mu: row.mu,
          sigma: row.sigma,
          evidence: { gamesPlayed: row.gamesPlayed, effectiveGames: row.gamesPlayed },
          updatedAt: NOW,
        })),
      )
      await seedPlayer(db, HERO_ID, 'Graph Hero')
      await seedRatingEvents(db, HERO_ID, 'ffa', 5)
      await db.update(matches).set({ seasonId: 's8' })
      await refreshHistoricalStandings(db)
      const data = await buildRankGraphImageData(db, kv, 'guild-1', HERO_ID, { scope: 'ffa', gameLimit: 3, season: 8 })
      expect(data.bands.some(band => band.cutoffScore != null)).toBe(true)
      await db.update(playerRatings).set({ mu: 100, publicRating: 1700 }).where(eq(playerRatings.mode, 'ffa'))
      const after = await buildRankGraphImageData(db, createTestKv(), 'guild-1', HERO_ID, {
        scope: 'ffa',
        gameLimit: 3,
        season: 8,
      })
      expect(after.bands.map(band => band.cutoffScore)).toEqual(data.bands.map(band => band.cutoffScore))
      const svg = await renderRankGraphSvg(data)
      expect(svg).toMatch(/text-anchor="end"[^>]*>\d+<\/text>/)
      expect(svg).toContain('>R1</text>')
      const noBands = await renderRankGraphSvg({ ...data, bands: [] })
      expect(noBands).toMatch(/text-anchor="end"[^>]*>\d+<\/text>/)
    } finally {
      sqlite.close()
    }
  })
  test('RP graphs focus on played ratings and show nearby divisions instead of the whole ladder', async () => {
    const svg = await renderRankGraphSvg({
      scope: 'overall',
      gameLimit: 2,
      seasonLabel: 'Season 12',
      ratingSystem: 'rp',
      player: {
        playerId: HERO_ID,
        displayName: 'Hero',
        avatarUrl: null,
        currentRating: 780,
        games: 2,
        points: [
          { x: 0, rating: 705 },
          { x: 1, rating: 685 },
          { x: 2, rating: 780 },
        ],
      },
      bands: PUBLIC_RATING_BANDS.toReversed().map(band => ({
        tier: band.tier,
        label: band.label,
        cutoffScore: band.minimum || null,
        color: '#ffffff',
      })),
    })
    expect(svg).toContain('OVERALL \u2008 Season 12')
    expect(svg).toContain('ROLE 4 II')
    expect(svg).toContain('ROLE 4 III')
    expect(svg).not.toContain('ROLE 1')
    expect(svg).not.toContain('ROLE 2')
  })
  test('band colors use the live division role, then the tier role, then neutral', () => {
    const config = {
      tiers: [
        { roleId: 'tier-role-1', label: 'Top', color: '#111111' },
        { roleId: 'tier-role-2', label: 'Low', color: '#222222' },
        { roleId: null, label: null, color: null },
      ],
      divisionPolicy: {
        version: 'recent-wins-v4',
        roleIdsByMinimum: { '1200': 'division-role-1', '1300': 'division-role-2' },
      },
    } as unknown as RankedRoleConfig
    const display = new Map([
      ['division-role-1', { name: 'Top III', color: '#AA0000' }],
      ['tier-role-1', { name: 'Top', color: '#00AA00' }],
      ['tier-role-2', { name: 'Low', color: null }],
    ])
    expect(getRankBandColor(config, display, 'tier1', 1200)).toBe('#AA0000')
    expect(getRankBandColor(config, display, 'tier1', 1300)).toBe('#00AA00')
    expect(getRankBandColor(config, display, 'tier2')).toBe('#979C9F')
    expect(getRankBandColor(config, display, 'tier3')).toBe('#979C9F')
    expect(getRankBandColor(config, new Map(), 'tier1')).toBe('#979C9F')
  })

  test('builds recent rating points and rank bands', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()

    try {
      await seedConfiguredRoles(kv)
      await kv.put(
        `${RANKED_ROLE_DISPLAY_KEY_PREFIX}guild-1`,
        JSON.stringify({
          version: 1,
          lastSuccessAt: 1,
          roles: { '55555555555555555': { name: 'Top', color: '#C92A2A' } },
        }),
      )
      await seedModeRatings(db, 'ffa', 20)
      await seedPlayer(db, HERO_ID, 'Graph Hero')
      await seedRatingEvents(db, HERO_ID, 'ffa', 5)

      const data = await buildRankGraphImageData(db, kv, 'guild-1', HERO_ID, {
        scope: 'ffa',
        gameLimit: 3,
      })

      expect(data.player.displayName).toBe('Graph Hero')
      expect(data.player.games).toBe(3)
      expect(data.player.points.map(point => point.x)).toEqual([0, 1, 2, 3])
      expect(data.player.points.map(point => point.rating)).toEqual([
        Math.round(displayRating(27, 6)),
        Math.round(displayRating(28, 6)),
        Math.round(displayRating(29, 6)),
        Math.round(displayRating(30, 6)),
      ])
      expect(data.bands.map(band => band.tier)).toContain('tier1')
      expect(data.bands.find(band => band.tier === 'tier1')?.color).toBe('#C92A2A')
      expect(data.bands.find(band => band.tier === 'tier2')?.color).toBe('#979C9F')

      const svg = await renderRankGraphSvg(data)
      expect(svg).toContain('Rank History')
      expect(svg).toContain('FFA')
      expect(svg).toContain('Graph Hero')
      expect(svg).toContain('ELO')
      expect(svg).not.toContain('FFA History')
      expect(svg).not.toContain('LAST 3 GAMES')
      expect(svg).not.toContain('Red Death')
    } finally {
      sqlite.close()
    }
  })

  test('builds a png command image', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()

    try {
      await seedConfiguredRoles(kv)
      await seedModeRatings(db, 'ffa', 20)
      await seedPlayer(db, HERO_ID, 'Graph Hero')
      await seedRatingEvents(db, HERO_ID, 'ffa', 5)

      const result = await buildRankCommandImages(db, kv, 'guild-1', HERO_ID, {
        scope: 'ffa',
        gameLimit: 3,
      })

      expect('content' in result ? result.content : undefined).toBeUndefined()
      expect('images' in result ? result.images.length : 0).toBe(1)
      expect('images' in result ? isPng(result.images[0]!.data) : false).toBe(true)
      expect('images' in result ? result.images[0]!.filename : '').toBe('rank-ffa-3.png')
    } finally {
      sqlite.close()
    }
  })

  test('colors the line and fill by visible rank band', async () => {
    const svg = await renderRankGraphSvg({
      scope: 'overall',
      gameLimit: 4,
      player: {
        playerId: HERO_ID,
        displayName: 'Graph Hero',
        avatarUrl: null,
        currentRating: 1450,
        games: 4,
        points: [
          { x: 0, rating: 1400 },
          { x: 1, rating: 1600 },
          { x: 2, rating: 2100 },
          { x: 3, rating: 1700 },
          { x: 4, rating: 1450 },
        ],
      },
      bands: [
        { tier: 'tier1', label: 'Rank 1', color: '#ff0000', cutoffScore: 2000 },
        { tier: 'tier2', label: 'Rank 2', color: '#00ff00', cutoffScore: 1500 },
        { tier: 'tier3', label: 'Rank 3', color: '#0000ff', cutoffScore: null },
      ],
    })

    expect(svg).toContain('id="rankGraphBandClip0"')
    expect(svg).toContain('id="rankGraphBandClip1"')
    expect(svg).toContain('id="rankGraphBandClip2"')
    for (const color of ['#ff0000', '#00ff00', '#0000ff']) {
      expect(svg).toContain(`fill="${color}" opacity="0.13"`)
      expect(svg).toContain(`stroke="${color}" stroke-opacity="0.16"`)
    }
    expect(svg).toContain('RANK 1')
    expect(svg).toContain('RANK 2')
    expect(svg).toContain('fill="#ff0000" opacity="0.9" font-size="16"')
  })

  test('uses nice whole-number x labels without crowding the end', async () => {
    const svg = await renderRankGraphSvg({
      scope: 'overall',
      gameLimit: 50,
      player: {
        playerId: HERO_ID,
        displayName: 'Graph Hero',
        avatarUrl: null,
        currentRating: 1700,
        games: 47,
        points: [
          { x: 0, rating: 1500 },
          { x: 47, rating: 1700 },
        ],
      },
      bands: [
        { tier: 'tier1', label: 'Rank 1', color: '#ff0000', cutoffScore: 1600 },
        { tier: 'tier2', label: 'Rank 2', color: '#00ff00', cutoffScore: null },
      ],
    })

    for (const tick of [0, 10, 20, 30, 40, 47]) {
      expect(svg).toContain(`>${tick}</text>`)
    }
    expect(svg).not.toContain('>45</text>')
  })

  test('returns a message when no ranked history exists', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()

    try {
      await seedConfiguredRoles(kv)
      await seedPlayer(db, HERO_ID, 'Graph Hero')

      const result = await buildRankCommandImages(db, kv, 'guild-1', HERO_ID, {
        scope: 'overall',
        gameLimit: 20,
      })

      expect('content' in result ? result.content : undefined).toBeString()
      expect('images' in result).toBe(false)
    } finally {
      sqlite.close()
    }
  })
})

async function seedConfiguredRoles(kv: KVNamespace): Promise<void> {
  await setRankedRoleCurrentRoles(kv, 'guild-1', {
    tier5: '11111111111111111',
    tier4: '22222222222222222',
    tier3: '33333333333333333',
    tier2: '44444444444444444',
    tier1: '55555555555555555',
  })
}

async function seedModeRatings(
  db: Awaited<ReturnType<typeof createTestDatabase>>['db'],
  mode: 'ffa',
  count: number,
): Promise<void> {
  for (let index = 1; index <= count; index++) {
    const playerId = `10001000000000${String(index).padStart(4, '0')}`
    await seedPlayer(db, playerId, `FFA ${index}`)
    await db.insert(playerRatings).values({
      playerId,
      mode,
      mu: 45 - index,
      sigma: 6,
      gamesPlayed: 12,
      wins: Math.max(0, 12 - index),
      lastPlayedAt: NOW,
    })
  }
}

async function seedPlayer(
  db: Awaited<ReturnType<typeof createTestDatabase>>['db'],
  playerId: string,
  displayName: string,
): Promise<void> {
  await db
    .insert(players)
    .values({
      id: playerId,
      displayName,
      avatarUrl: null,
      createdAt: NOW,
    })
    .onConflictDoNothing()
}

async function seedRatingEvents(
  db: Awaited<ReturnType<typeof createTestDatabase>>['db'],
  playerId: string,
  mode: 'duel' | 'duo' | 'squad' | 'ffa',
  count: number,
  options: { prefix?: string; seasonId?: string; status?: string } = {},
): Promise<void> {
  const gameMode = { duel: '1v1', duo: '2v2', squad: '4v4', ffa: 'ffa' }[mode]
  for (let index = 0; index < count; index++) {
    const matchId = `rank-graph-${options.prefix ?? mode}-${index}`
    await db.insert(matches).values({
      id: matchId,
      gameMode,
      status: options.status ?? 'completed',
      seasonId: options.seasonId,
      createdAt: NOW + index,
      completedAt: NOW + index,
    })
    await db.insert(playerRatingEvents).values({
      matchId,
      playerId,
      mode,
      seasonId: options.seasonId,
      gameMode,
      ratingBeforeMu: 25 + index,
      ratingBeforeSigma: 6,
      ratingAfterMu: 26 + index,
      ratingAfterSigma: 6,
      gamesDelta: 1,
      winsDelta: index % 2 === 0 ? 1 : 0,
      importedGamesDelta: 0,
      effectiveGamesDelta: 1,
      winsVsTier1Delta: 0,
      winsVsTier2PlusDelta: 0,
      effectiveWinsVsTier1Delta: 0,
      effectiveWinsVsTier2PlusDelta: 0,
      matchCreatedAt: NOW + index,
      matchCompletedAt: NOW + index,
      updatedAt: NOW + index,
    })
  }
}

function isPng(bytes: Uint8Array): boolean {
  return Array.from(bytes.slice(0, 8)).join(',') === '137,80,78,71,13,10,26,10'
}
