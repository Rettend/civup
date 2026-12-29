import type { LobbySnapshot } from '../../src/services/activity/session-state.ts'
import { describe, expect, test } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { playerRatings, players, seasonRatingStates, seasons } from '@civup/db'
import { leaderboardModesToGameModes } from '@civup/game'
import { PUBLIC_RATING_BANDS, PUBLIC_RATING_FORMULA_VERSION, publicRatingRank } from '@civup/rating'
import { rankedPreviewEmbeds } from '../../src/embeds/ranked-preview.ts'
import { formatPublicRatingSnapshotChange } from '../../src/embeds/rating-change.ts'
import { attachLobbyBalanceRatingsToSnapshot } from '../../src/services/activity/session-state.ts'
import { buildPlayerLeaderboardImageData, renderPlayerLeaderboardSvg } from '../../src/services/leaderboard/image.ts'
import { buildLeaderboardRankByPlayer } from '../../src/services/leaderboard/rank.ts'
import {
  getStoredLeaderboardModeSnapshot,
  leaderboardModeSnapshotKey,
  normalizeLeaderboardModeSnapshot,
  rebuildLeaderboardModeSnapshot,
} from '../../src/services/leaderboard/snapshot.ts'
import { getPlayerStatsRankProfile } from '../../src/services/player/rank.ts'
import { getPublicLeaderboard } from '../../src/services/public-statistics/leaderboard.ts'
import { loadPublicModeRanksWithLabels } from '../../src/services/public-statistics/players.ts'
import { getRankedRoleConfig } from '../../src/services/ranked/roles.ts'
import { resolveSeasonSelection } from '../../src/services/season/selection.ts'
import { insertRunningRpSeason } from '../helpers/ranked-season.ts'
import { createTestDatabase, createTestKv } from '../helpers/test-env.ts'

describe('public rank integration', () => {
  test('the rank ladder lists RP ranges for every division', async () => {
    const ladder = JSON.stringify(rankedPreviewEmbeds(await getRankedRoleConfig(createTestKv(), 'guild')))
    expect(ladder).toContain('Role 4 III')
    expect(ladder).toContain('700–799 RP')
    expect(ladder).toContain('1500+ RP')
    expect(ladder).not.toContain('Top ')
  })

  test('Squad ladders need the games of the top rank and order by RP, as FFA does with its own minimum', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await db.insert(seasons).values({
        id: 's9',
        name: 'Season 9',
        seasonNumber: 9,
        startsAt: 1000,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
        isolatedRatingsEnabled: true,
      })
      // 1589 RP is the top rank by RP alone, but 17 effective games stop one rank short of it and leave no Squad position.
      const cases = [
        { id: '100000000000000001', rating: 1589, games: 17 },
        { id: '100000000000000002', rating: 1400, games: 40 },
        { id: '100000000000000003', rating: 1200, games: 40 },
      ]
      for (const { id, rating, games } of cases) {
        await db.insert(players).values({ id, displayName: id, createdAt: 0 })
        await db.insert(playerRatings).values([
          { playerId: id, mode: 'global', mu: 10, sigma: 3, gamesPlayed: 40, effectiveGames: 40, publicRating: rating },
          ...(['squad', 'ffa'] as const).map(mode => ({
            playerId: id,
            mode,
            mu: 10,
            sigma: 3,
            gamesPlayed: 40,
            wins: 20,
            effectiveGames: games,
            publicRating: rating,
            lastPlayedAt: 1500,
          })),
        ])
        await db.insert(seasonRatingStates).values(
          (['squad', 'ffa'] as const).map(mode => ({
            seasonId: 's9',
            playerId: id,
            mode,
            mu: 10,
            sigma: 3,
            publicRating: rating,
            seasonGames: 5,
            evidence: { effectiveGames: games },
            updatedAt: 1500,
          })),
        )
      }
      const [capped, earned, lower] = cases.map(row => row.id) as [string, string, string]

      const snapshot = await rebuildLeaderboardModeSnapshot(db, kv, 'squad', 2000)
      const cappedMinimum = publicRatingRank(1400).minimum
      expect(
        (await getStoredLeaderboardModeSnapshot(kv, 'squad'))?.rows.find(row => row.playerId === capped),
      ).toMatchObject({ effectiveGames: 17, rankMinimum: cappedMinimum })
      // The ladder tiers and the lobby's mode ranks show the rank games played allow, like /stats.
      expect(snapshot.rows.find(row => row.playerId === earned)?.rankMinimum).toBe(publicRatingRank(1400).minimum)
      expect(snapshot.leadingTiers).toEqual([publicRatingRank(1400).tier, publicRatingRank(1200).tier])
      const lobby = { draftConfig: {}, entries: [{ playerId: capped }, { playerId: earned }] } as LobbySnapshot
      const attached = await attachLobbyBalanceRatingsToSnapshot(
        kv,
        leaderboardModesToGameModes('squad')[0]!,
        lobby,
        snapshot,
      )
      const cappedBand = PUBLIC_RATING_BANDS.find(band => band.minimum === cappedMinimum)!
      expect(attached.entries[0]?.balanceRating?.modeRank).toEqual({
        tier: cappedBand.tier,
        ...(cappedBand.division ? { division: cappedBand.division } : {}),
      })
      expect(attached.entries[1]?.balanceRating?.modeRank?.tier).toBe('tier2')

      const expectedOrder = [earned, lower]
      const data = await buildPlayerLeaderboardImageData(db, 'squad', snapshot.rows)
      expect(data.rows.map(row => row.playerId)).toEqual(expectedOrder)
      expect(data.rows.map(row => row.displayRating)).toEqual([1400, 1200])
      expect(data.rows.map(row => row.rankTier)).toEqual([publicRatingRank(1400).tier, publicRatingRank(1200).tier])
      const svg = await renderPlayerLeaderboardSvg(data, { avatarData: new Map() })
      expect(svg.match(/data-rank-tier="/g)).toHaveLength(data.rows.length)
      expect([...buildLeaderboardRankByPlayer(snapshot)].sort((a, b) => a[1] - b[1]).map(([id]) => id)).toEqual(
        expectedOrder,
      )

      // FFA keeps its own minimum: the capped player has a position, first by RP, with the rank their games allow.
      const ffa = await rebuildLeaderboardModeSnapshot(db, kv, 'ffa', 2000)
      const ffaData = await buildPlayerLeaderboardImageData(db, 'ffa', ffa.rows)
      expect(ffaData.rows.map(row => row.playerId)).toEqual([capped, earned, lower])
      expect(ffaData.rows[0]!.rankTier).toBe(cappedBand.tier)
      // Without Placement too, a position needs 5 rated games in the mode this season.
      await db
        .update(seasonRatingStates)
        .set({ seasonGames: 4 })
        .where(and(eq(seasonRatingStates.playerId, capped), eq(seasonRatingStates.mode, 'ffa')))
      const shortFfa = await rebuildLeaderboardModeSnapshot(db, kv, 'ffa', 2100)
      expect([...buildLeaderboardRankByPlayer(shortFfa)].map(([id]) => id)).toEqual([earned, lower])
      expect(shortFfa.leadingTiers).toHaveLength(2)

      // Snapshots saved with the old held-rank field still load and show the RP band.
      const old = normalizeLeaderboardModeSnapshot('squad', {
        ...JSON.parse((await kv.get(leaderboardModeSnapshotKey('squad')))!),
        rows: snapshot.rows.map(row => ({ ...row, effectiveGames: undefined, heldRankMinimum: 1100 })),
      })!
      expect(old.rows).toHaveLength(3)
      expect(old.rows.some(row => 'heldRankMinimum' in row)).toBe(false)
      expect([...buildLeaderboardRankByPlayer(old)].map(([id]) => id)).toEqual([capped, earned, lower])
    } finally {
      sqlite.close()
    }
  })

  test('five games only earn an FFA ladder position with four effective games, and no Duel position', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await insertRunningRpSeason(db)
      await db.update(seasons).set({ publicReadsEnabled: true })
      const unranked = '100000000000000001'
      const ranked = '100000000000000002'
      await db.insert(players).values([unranked, ranked].map(id => ({ id, displayName: id, createdAt: 0 })))
      await db.insert(playerRatings).values([
        { playerId: unranked, mode: 'ffa', mu: 25, sigma: 5, gamesPlayed: 5, effectiveGames: 3.5, publicRating: 963 },
        { playerId: ranked, mode: 'ffa', mu: 25, sigma: 5, gamesPlayed: 5, effectiveGames: 4, publicRating: 650 },
      ])
      await db.insert(playerRatings).values(
        [unranked, ranked].map(playerId => ({
          playerId,
          mode: 'duel',
          mu: 25,
          sigma: 5,
          gamesPlayed: 5,
          effectiveGames: 5,
          publicRating: 900,
        })),
      )
      const [season] = await db.select({ id: seasons.id }).from(seasons)
      await db.insert(seasonRatingStates).values(
        [unranked, ranked].flatMap(playerId =>
          (['ffa', 'duel'] as const).map(mode => ({
            seasonId: season!.id,
            playerId,
            mode,
            mu: 25,
            sigma: 5,
            seasonGames: 5,
            evidence: {},
            updatedAt: 1500,
          })),
        ),
      )
      expect([...buildLeaderboardRankByPlayer(await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 2000))]).toEqual([])
      const built = await rebuildLeaderboardModeSnapshot(db, kv, 'ffa', 2000)
      expect([...buildLeaderboardRankByPlayer(built)]).toEqual([[ranked, 1]])
      const snapshot = (await getStoredLeaderboardModeSnapshot(kv, 'ffa'))!
      expect(snapshot.rows.find(row => row.playerId === unranked)).toMatchObject({
        effectiveGames: 3.5,
        rankMinimum: null,
        publicRating: 963,
        mu: 25,
        sigma: 5,
      })
      expect(snapshot.tierCounts).toEqual([{ tier: 'tier4', players: 1 }])
      expect(snapshot.leadingTiers).toEqual(['tier4'])
      expect([...buildLeaderboardRankByPlayer(snapshot)]).toEqual([[ranked, 1]])
      const data = await buildPlayerLeaderboardImageData(db, 'ffa', snapshot.rows, { rowLimit: 1 })
      expect(data.rows.map(row => row.playerId)).toEqual([ranked])

      // A version 6 snapshot, saved while modes shared the combined rating, loads with the same ladder until it is
      // rebuilt, without its hybrid skills.
      const stored = JSON.parse((await kv.get(leaderboardModeSnapshotKey('ffa')))!)
      await kv.put(
        leaderboardModeSnapshotKey('ffa'),
        JSON.stringify({ ...stored, version: 6, skillsByPlayerId: { [ranked]: { mean: 1, variance: 1 } } }),
      )
      const loaded = (await getStoredLeaderboardModeSnapshot(kv, 'ffa'))!
      expect(loaded.rows).toEqual(snapshot.rows)
      expect(loaded.tierCounts).toEqual(snapshot.tierCounts)
      expect(loaded.leadingTiers).toEqual(snapshot.leadingTiers)
      expect([...buildLeaderboardRankByPlayer(loaded)]).toEqual([[ranked, 1]])
      expect(loaded.skillsByPlayerId).toBeUndefined()
      expect(normalizeLeaderboardModeSnapshot('ffa', { ...stored, version: 5 })).toBeNull()
      await kv.put(leaderboardModeSnapshotKey('ffa'), JSON.stringify(stored))

      const lobby = { draftConfig: {}, entries: [{ playerId: unranked }] } as LobbySnapshot
      const attached = await attachLobbyBalanceRatingsToSnapshot(kv, 'ffa', lobby)
      expect(attached.entries[0]?.balanceRating).toMatchObject({
        publicRating: 963,
        mu: 25,
        sigma: 5,
        rank: null,
        modeRank: null,
      })
      const profile = await getPlayerStatsRankProfile(db, kv, 'guild', unranked, 2000)
      expect(profile.rankProfile.modes.ffa).toMatchObject({ rank: null, tier: null, eligible: false, rating: 963 })

      const selected = await resolveSeasonSelection(db, 'current')
      const { ranks } = await loadPublicModeRanksWithLabels(db, kv, 'guild', selected, [unranked], ['ffa'], [])
      expect(ranks.get(unranked)?.ratings[0]).toMatchObject({ rank: null, tier: null, rating: 963 })
      const page = await getPublicLeaderboard(db, kv, 'guild', 'ffa', {
        season: 'current',
        offset: 0,
        limit: 10,
        playerId: unranked,
      })
      expect(page).toMatchObject({ total: 1, focus: null, items: [{ player: { playerId: ranked }, position: 1 }] })

      const old = (await kv.get(leaderboardModeSnapshotKey('ffa'), 'json')) as {
        version: number
        rows: Array<{ playerId: string; heldRankMinimum?: number | null }>
        leadingTiers: Array<string | null>
      }
      expect(old.version).toBe(8)
      delete old.rows.find(row => row.playerId === unranked)!.heldRankMinimum
      old.leadingTiers.unshift(null)
      await kv.put(leaderboardModeSnapshotKey('ffa'), JSON.stringify(old))
      const compatible = (await getStoredLeaderboardModeSnapshot(kv, 'ffa'))!
      expect([...buildLeaderboardRankByPlayer(compatible)]).toEqual([[ranked, 1]])
      expect(compatible.leadingTiers).toEqual(['tier4'])
    } finally {
      sqlite.close()
    }
  })

  test('ladders keep their season scope rating rules, and lobbies get the RP part only while RP is visible', async () => {
    const { db, sqlite } = await createTestDatabase()
    const kv = createTestKv()
    try {
      await insertRunningRpSeason(db)
      const lobby = { draftConfig: {}, entries: [{ playerId: 'p1' }] } as LobbySnapshot

      const hidden = await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 2000)
      expect(hidden.publicReadsEnabled).toBe(false)
      expect(hidden.ratingRules).toMatchObject({
        ratingPolicy: 'rp-v3',
        publicRatingOffset: 0,
        formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
        calibration: { version: 'test-duel', scope: 'duel' },
      })
      expect((await getStoredLeaderboardModeSnapshot(kv, 'duel'))?.ratingRules).toEqual(hidden.ratingRules)
      expect((await attachLobbyBalanceRatingsToSnapshot(kv, '1v1', lobby, hidden)).ratingRules).toEqual({
        ratingPolicy: 'rp-v3',
      })

      await db.update(seasons).set({ publicReadsEnabled: true }).where(eq(seasons.id, 's9'))
      const visible = await rebuildLeaderboardModeSnapshot(db, kv, 'duel', 3000)
      expect((await attachLobbyBalanceRatingsToSnapshot(kv, '1v1', lobby, visible)).ratingRules).toEqual({
        ratingPolicy: 'rp-v3',
        publicRating: {
          formulaVersion: PUBLIC_RATING_FORMULA_VERSION,
          offset: 0,
          calibration: visible.ratingRules!.calibration,
        },
      })
    } finally {
      sqlite.close()
    }
  })

  test('leaderboard ordering uses public RP, while pending or missing public values never substitute hidden rating', async () => {
    const { db, sqlite } = await createTestDatabase()
    try {
      await db.insert(seasons).values({
        id: 's9',
        name: 'Season 9',
        seasonNumber: 9,
        startsAt: 1000,
        active: true,
        ratingSystem: 'rp',
        publicReadsEnabled: true,
      })
      const rows = [
        {
          playerId: 'high-hidden',
          mode: 'duel' as const,
          mu: 70,
          sigma: 3,
          gamesPlayed: 20,
          wins: 10,
          lastPlayedAt: 1500,
          publicRating: 750,
        },
        {
          playerId: 'high-public',
          mode: 'duel' as const,
          mu: 10,
          sigma: 3,
          gamesPlayed: 20,
          wins: 10,
          lastPlayedAt: 1500,
          publicRating: 1200,
        },
      ]
      const data = await buildPlayerLeaderboardImageData(db, 'duel', rows)
      expect(data.rows.map(row => row.playerId)).toEqual(['high-public', 'high-hidden'])
      expect(data.rows.map(row => row.displayRating)).toEqual([1200, 750])
      const svg = await renderPlayerLeaderboardSvg(data, { avatarData: new Map() })
      expect(svg).toContain('>RP</text>')
      expect(data.rows.map(row => row.rankTier)).toEqual(['tier2', 'tier4'])
      expect(svg.match(/data-rank-tier="/g)).toHaveLength(2)
      const unranked = await renderPlayerLeaderboardSvg(
        { ...data, rows: data.rows.map(row => ({ ...row, rankTier: null })) },
        { avatarData: new Map() },
      )
      expect(unranked).not.toContain('data-rank-tier')
      const mixed = await renderPlayerLeaderboardSvg(
        { ...data, rows: [{ ...data.rows[0]!, displayRating: 950, rankTier: null }, ...data.rows] },
        { avatarData: new Map() },
      )
      const numbers = [
        ...mixed.matchAll(/<text x="([\d.]+)" y="\d+" fill="[^"]+" font-size="22" font-weight="900">\d+</g),
      ]
      const icons = [...mixed.matchAll(/<svg x="([\d.]+)"[^>]*data-rank-tier/g)]
      const header = [...mixed.matchAll(/<text x="([\d.]+)"[^>]*letter-spacing="1.4">RP</g)]
      expect(numbers).toHaveLength(3)
      expect(icons).toHaveLength(2)
      // Each of the two columns has one x for its numbers, header and icons, 4px after the 20px icon.
      const columns = [...new Set(numbers.map(match => match[1]))]
      expect(columns).toHaveLength(2)
      expect(header.map(match => match[1])).toEqual(columns)
      for (const icon of icons) expect(columns.map(Number)).toContainEqual(Number(icon[1]) + 24)
      await expect(
        buildPlayerLeaderboardImageData(db, 'duel', [{ ...rows[0]!, publicRating: undefined }]),
      ).rejects.toThrow('incomplete')
      await db.update(seasons).set({ publicReadsEnabled: false })
      await expect(buildPlayerLeaderboardImageData(db, 'duel', rows)).rejects.toThrow('not ready')
      expect(
        formatPublicRatingSnapshotChange({
          ratingSystem: 'rp',
          publicRatingBefore: 750.49,
          publicRatingAfter: 750.51,
          publicRatingReady: true,
        }),
      ).toBe('` +1` 📈 `( 751)`')
      expect(
        formatPublicRatingSnapshotChange({
          ratingSystem: 'rp',
          publicRatingBefore: 750.49,
          publicRatingAfter: 750.48,
          publicRatingReady: true,
        }),
      ).toBe('` +0` 📈 `( 750)`')
      expect(formatPublicRatingSnapshotChange({ ratingSystem: 'rp', publicRatingReady: false })).toBe(
        '`Rating pending`',
      )
    } finally {
      sqlite.close()
    }
  })
})
