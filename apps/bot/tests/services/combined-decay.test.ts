import { expect, test } from 'bun:test'
import { publicRatingDecayPolicies, seasons } from '@civup/db'
import { loadPublicRatingDecayPolicy } from '../../src/services/season/decay.ts'
import { checkSeasonReplay, prepareSeasonPolicyChange } from '../../src/services/season/replay.ts'
import { runAtomicSeasonBatch } from '../../src/services/season/report.ts'
import { useCombinedRating } from '../helpers/combined-season.ts'
import { createRankedSeasonFixture } from '../helpers/ranked-season.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

test('decay stops once the latest season ranks all modes combined', async () => {
  const { db, sqlite } = await createTestDatabase()
  try {
    await db.insert(seasons).values({ id: 's9', seasonNumber: 9, name: 'Season 9', startsAt: 1000, active: true })
    await db.delete(publicRatingDecayPolicies)
    await db.insert(publicRatingDecayPolicies).values({ version: 'rp-decay-v1', enabledAt: 1000 })
    expect(await loadPublicRatingDecayPolicy(db)).not.toBeNull()
    await useCombinedRating(db, 's9')
    expect(await loadPublicRatingDecayPolicy(db)).toBeNull()
  } finally {
    sqlite.close()
  }
})

test('the switch to the combined rank keeps no RP decay, so a later correction reproduces it', async () => {
  const f = await createRankedSeasonFixture()
  const DAY = 86_400_000
  try {
    f.sqlite.run('update public_rating_decay_policies set enabled_at=0')
    // The top player climbs above the RP where decay starts, then stops playing for longer than the reserve.
    for (const [index, loser] of ['p6', 'p5', 'p4', 'p6', 'p5', 'p4'].entries())
      await f.reportGame(`w${index}`, 'p7', loser, 2000 + index * 2000, 3000 + index * 2000)
    await f.reportGame('m1', 'p7', 'p6', 200 * DAY, 200 * DAY + 1000)
    const event = () =>
      f.sqlite
        .query(
          "select public_rating_before, public_decay_delta from player_rating_events where match_id='m1' and player_id='p7' and mode='duel'",
        )
        .get() as { public_rating_before: number; public_decay_delta: number | null }
    // Live, the top player's Duel RP decayed during the gap.
    const live = event()
    expect(live.public_decay_delta).toBeLessThan(0)

    f.sqlite.run("update matches set status='completed'")
    f.sqlite.run("update rating_maintenance set state='paused', generation=generation+1")
    const now = 200 * DAY + 5000
    const prepared = await prepareSeasonPolicyChange(f.db, 's2', { ratingPolicy: 'combined' }, now)
    await runAtomicSeasonBatch(f.db, prepared.queries)
    f.sqlite.run("update rating_maintenance set state='open', generation=generation+1")
    // The combined rank has no decay, so the switch replays the gap without it, as every later replay does.
    const switched = event()
    expect(switched.public_decay_delta ?? 0).toBe(0)
    const previous = f.sqlite
      .query(
        "select public_rating_after from player_rating_events where match_id='w5' and player_id='p7' and mode='duel'",
      )
      .get() as { public_rating_after: number }
    expect(switched.public_rating_before).toBe(previous.public_rating_after)
    expect(await checkSeasonReplay(f.db, 's2', now)).toBeGreaterThan(0)
  } finally {
    f.close()
  }
})
