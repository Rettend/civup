import type { CloudflareD1Parameter } from '../../../../scripts/cloudflare-client.ts'
import type { DiscordRankObservation } from '../../scripts/rank-role-preview.ts'
import { expect, test } from 'bun:test'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { divisionRankPolicies, divisionRankStates, playerRatings, players, seasons } from '@civup/db'
import { OVERALL_RANK_POLICY_VERSION, PUBLIC_RATING_BANDS, resolveOverallRank } from '@civup/rating'
import { privateRankPreviewOutput, rankPreviewOptions } from '../../scripts/preview-rank-role-updates.ts'
import {
  createRankPreviewDatabase,
  observeDiscordRanks,
  previewRankRoleUpdates,
} from '../../scripts/rank-role-preview.ts'
import { setRankProof } from '../helpers/rank-proof.ts'
import { createTestDatabase } from '../helpers/test-env.ts'

const now = 1_800_000_000_000
const role = (minimum: number) => `rank-${minimum}`
const rank = (rating: number) =>
  resolveOverallRank({ modes: [{ mode: 'duel', rating, effectiveGames: 50, proof: null }] })

async function setup(version = OVERALL_RANK_POLICY_VERSION) {
  const { db, sqlite } = await createTestDatabase()
  await db.insert(players).values({ id: 'player', displayName: 'Synthetic Player', createdAt: 0 })
  await db.insert(seasons).values({
    id: 'season',
    seasonNumber: 1,
    name: 'Season 1',
    startsAt: 0,
    active: true,
    ratingSystem: 'rp',
    publicReadsEnabled: true,
    isolatedRatingsEnabled: true,
  })
  await db.insert(playerRatings).values([
    { playerId: 'player', mode: 'global', publicRating: 1000, effectiveGames: 50 },
    { playerId: 'player', mode: 'duel', publicRating: 1200, effectiveGames: 50 },
  ])
  await db.insert(divisionRankPolicies).values({
    guildId: 'guild',
    seasonId: 'season',
    version,
    phase: 'active',
    updatedAt: 0,
    configJson: JSON.stringify({
      preparation: {
        version: 1,
        guildId: 'guild',
        status: 'prepared',
        sourceRoleIds: ['old-broad-role'],
        unrankedRoleId: 'unranked',
        roleIdsByMinimum: Object.fromEntries(PUBLIC_RATING_BANDS.map(band => [band.minimum, role(band.minimum)])),
      },
    }),
  })
  await db.insert(divisionRankStates).values({
    guildId: 'guild',
    playerId: 'player',
    sourceRevision: -1,
    resultJson: JSON.stringify({ ...rank(900), playerId: 'player' }),
    desiredRoleId: role(900),
    appliedRoleId: role(1200),
    nextCheckAt: 0,
    pending: false,
  })
  const queries: string[] = []
  const readDb = createRankPreviewDatabase({
    async d1Query<T>(query: string, params: readonly CloudflareD1Parameter[] = []) {
      queries.push(query)
      const statement = sqlite.prepare(query)
      // Exercise D1's named-object response rather than SQLite's positional values.
      // Duplicate selected names would be lost before the adapter sees the JSON.
      expect(new Set(statement.columnNames).size).toBe(statement.columnNames.length)
      return [{ success: true, results: statement.all(...params) as T[], meta: {}, errors: [] }]
    },
  })
  const observation: DiscordRankObservation = {
    complete: true,
    error: null,
    members: [{ user: { id: 'player', username: 'Synthetic Player' }, roles: [role(900), 'unrelated-role'] }],
    bot: { user: { id: 'bot', bot: true }, roles: ['bot-role'] },
    roles: [
      { id: 'bot-role', name: 'Bot', managed: true, position: 100, permissions: String(1n << 28n) },
      ...['old-broad-role', 'unranked', ...PUBLIC_RATING_BANDS.map(band => role(band.minimum))].map((id, index) => ({
        id,
        name: id,
        managed: false,
        position: index + 1,
        permissions: '0',
      })),
    ],
  }
  const preview = (observe: () => Promise<DiscordRankObservation> = async () => observation) =>
    previewRankRoleUpdates({ db: readDb, guildId: 'guild', observe, now })
  return { db, sqlite, readDb, queries, observation, preview }
}

test('fresh ranks replace stale saved intentions and compare real Discord memberships, without writes', async () => {
  const env = await setup()
  try {
    const changes = env.sqlite.query('select total_changes() as n').get()
    env.sqlite.exec('PRAGMA query_only = ON')
    const report = await env.preview()
    expect(report.players[0]).toMatchObject({
      playerId: 'player',
      status: 'change',
      currentManagedRoleIds: [role(900)],
      intendedRoleId: role(1200),
      addRoleIds: [role(1200)],
      removeRoleIds: [role(900)],
      savedIntention: { roleId: role(900), appliedRoleId: role(1200), freshness: 'stale-source', pending: false },
    })
    expect(report.backlog.staleSources).toBe(1)
    expect(report.evaluatedAt).toBe(now)
    expect(report.capturedAt).toBeGreaterThan(0)
    expect(report.hypotheticalDifferences).toEqual({ players: 1, additions: 1, removals: 1 })
    expect(env.sqlite.query('select total_changes() as n').get()).toEqual(changes)
    expect(env.queries.every(query => /^select\b/i.test(query))).toBe(true)
  } finally {
    env.sqlite.close()
  }
})

test('a mode rank held down by recent wins gives a lower intended role than RP alone', async () => {
  const env = await setup()
  try {
    // 1200 RP is Legion-level, but the latest 30 Duel games hold no wins against that tier.
    const proof = { seasonId: 'season', playerId: 'player', mode: 'duel', seasonGames: 30, tier3: 3 }
    await setRankProof(env.db, proof)
    const held = (await env.preview()).players[0]!
    expect(held.freshRank?.minimum).toBe(1100)
    expect(held.intendedRoleId).toBe(role(1100))
    await setRankProof(env.db, { ...proof, tier2: 1 })
    const earned = (await env.preview()).players[0]!
    expect(earned.freshRank?.minimum).toBe(1200)
    expect(earned.intendedRoleId).toBe(role(1200))
    expect(env.queries.every(query => /^select\b/i.test(query))).toBe(true)
  } finally {
    env.sqlite.close()
  }
})

test('a policy stored under an earlier version is calculated with the current policy', async () => {
  const env = await setup('best-mode-quality-v1')
  try {
    const report = await env.preview()
    expect(report.policy).toMatchObject({
      storedPolicyVersion: 'best-mode-quality-v1',
      effectivePolicyVersion: OVERALL_RANK_POLICY_VERSION,
    })
    expect(report.players[0]?.freshRank?.policyVersion).toBe(OVERALL_RANK_POLICY_VERSION)
    expect(report.players[0]?.status).toBe('change')
  } finally {
    env.sqlite.close()
  }
})

test('current Discord duplicates and legacy roles are removed, unrelated roles are untouched', async () => {
  const env = await setup()
  try {
    env.observation.members[0]!.roles = [role(1200), role(900), 'old-broad-role', 'unrelated-role']
    const report = await env.preview()
    expect(report.players[0]?.addRoleIds).toEqual([])
    expect(report.players[0]?.removeRoleIds).toEqual(['old-broad-role', role(900)])
    env.observation.members[0]!.roles = [role(1200), 'unrelated-role']
    expect((await env.preview()).players[0]?.status).toBe('unchanged')
  } finally {
    env.sqlite.close()
  }
})

test('player role differences include readable names beside IDs', async () => {
  const env = await setup()
  try {
    env.observation.roles.find(row => row.id === role(900))!.name = 'Bronze III'
    env.observation.roles.find(row => row.id === role(1200))!.name = 'Silver II'
    const row = (await env.preview()).players[0]!
    expect(row.currentManagedRoles).toEqual([{ id: role(900), name: 'Bronze III' }])
    expect(row.intendedRole).toEqual({ id: role(1200), name: 'Silver II' })
    expect(row.addRoles).toEqual([{ id: role(1200), name: 'Silver II' }])
    expect(row.removeRoles).toEqual([{ id: role(900), name: 'Bronze III' }])
    env.observation.roles = env.observation.roles.filter(discordRole => discordRole.id !== row.intendedRoleId)
    expect((await env.preview()).players[0]?.intendedRole).toEqual({ id: role(1200), name: null })
  } finally {
    env.sqlite.close()
  }
})

test('joined snapshot selections retain distinct source, state, and identity fields through D1 JSON', async () => {
  const env = await setup()
  try {
    env.sqlite.exec("insert into division_rank_sources(player_id, revision) values ('player', 71)")
    env.sqlite.exec(
      "update division_rank_states set source_revision = 17, pending = 1, projection_pending = 1, last_error = 'Synthetic existing error'",
    )
    const report = await env.preview()
    expect(
      env.queries.some(
        query => query.includes('left join "players"') && query.includes('left join "division_rank_sources"'),
      ),
    ).toBe(true)
    expect(report.players[0]).toMatchObject({
      playerId: 'player',
      displayName: 'Synthetic Player',
      intendedRoleId: role(1200),
      savedIntention: {
        sourceRevision: 17,
        currentSourceRevision: 71,
        pending: true,
        roleId: role(900),
        appliedRoleId: role(1200),
        error: 'Synthetic existing error',
      },
    })
    expect(report.backlog).toMatchObject({ pendingRoles: 1, pendingProjections: 1, staleSources: 1, errors: 1 })
  } finally {
    env.sqlite.close()
  }
})

test('uncalculated saved rows still get fresh intentions and do not masquerade as a removal plan', async () => {
  const env = await setup()
  try {
    env.sqlite.exec('update division_rank_states set result_json = null, desired_role_id = null')
    const row = (await env.preview()).players[0]!
    expect(row.intendedRoleId).toBe(role(1200))
    expect(row.savedIntention?.freshness).toBe('uncalculated')
    expect(row.removeRoleIds).toEqual([role(900)])
  } finally {
    env.sqlite.close()
  }
})

test.each(['best-mode-quality-v1', 'best-mode-one-division-v2'])(
  'results saved under %s with fields no longer used are accepted and marked stale',
  async version => {
    const env = await setup(version)
    try {
      const saved = {
        ...rank(1200),
        policyVersion: version,
        playerId: 'player',
        recent: { at: now, effectiveGames: 4, highRankWins: 2, eliteWins: 1 },
        qualityUplift: true,
        qualityMinimum: 1200,
        base: PUBLIC_RATING_BANDS[0],
      }
      env.sqlite
        .prepare('update division_rank_states set result_json = ?, source_revision = 0, next_check_at = null')
        .run(JSON.stringify(saved))
      const row = (await env.preview()).players[0]!
      expect(row.reasons).not.toContain('invalid-saved-result')
      expect(row.savedIntention).toMatchObject({ freshness: 'stale-policy', policyVersion: version })
      expect(row.intendedRoleId).toBe(role(1200))
    } finally {
      env.sqlite.close()
    }
  },
)

test('a current saved result without extra fields is current', async () => {
  const env = await setup()
  try {
    env.sqlite
      .prepare('update division_rank_states set result_json = ?, source_revision = 0, next_check_at = null')
      .run(JSON.stringify({ ...rank(1200), playerId: 'player' }))
    const row = (await env.preview()).players[0]!
    expect(row.savedIntention).toMatchObject({ freshness: 'current-at-capture' })
    expect(row.freshRank?.minimum).toBe(1200)
  } finally {
    env.sqlite.close()
  }
})

test('paused maintenance, active writers, and retry delays are disclosed rather than called applicable changes', async () => {
  const env = await setup()
  try {
    env.sqlite.exec("update rating_maintenance set state = 'paused'")
    env.sqlite.exec("insert into rating_mutation_leases values ('writer', 'synthetic-match', 0, 0)")
    env.sqlite.exec(`update division_rank_states set retry_at = ${now + 1000}`)
    const report = await env.preview()
    expect(report.players[0]?.status).toBe('blocked')
    expect(report.players[0]?.reasons).toEqual(
      expect.arrayContaining(['rating-maintenance-not-open', 'rating-writers', 'retry-not-due']),
    )
    expect(report.players[0]?.intendedRoleId).toBe(role(1200))
    expect(report.locks.ratingWriters).toHaveLength(1)
    expect(report.backlog.retryDelayed).toBe(1)
    expect(report.hypotheticalRecovery).toBe(true)
    expect(report.hypotheticalDifferences).toEqual({ players: 1, additions: 1, removals: 1 })
  } finally {
    env.sqlite.close()
  }
})

test('a source revision changed during the read invalidates the preview', async () => {
  const env = await setup()
  try {
    const report = await env.preview(async () => {
      env.sqlite.exec("update player_ratings set public_rating = 1300 where mode = 'duel'")
      env.sqlite.exec(
        "insert into division_rank_sources(player_id, revision) values ('player', 1) on conflict(player_id) do update set revision = revision + 1",
      )
      return env.observation
    })
    expect(report.players[0]?.status).toBe('stale')
    expect(report.sourceChanged).toBe(true)
    expect(report.players[0]?.reasons).toContain('source-changed-during-preview')
    expect(report.hypotheticalDifferences).toEqual({ players: 0, additions: 0, removals: 0 })
  } finally {
    env.sqlite.close()
  }
})

test('routine bookkeeping, member discovery, and another player’s rank work do not invalidate every row', async () => {
  const env = await setup()
  try {
    await env.db.insert(players).values({ id: 'other-player', displayName: 'Other Synthetic Player', createdAt: 0 })
    await env.db.insert(divisionRankStates).values({ guildId: 'guild', playerId: 'other-player', nextCheckAt: 0 })
    env.observation.members.push({ user: { id: 'other-player' }, roles: ['old-broad-role'] })
    const report = await env.preview(async () => {
      env.sqlite.exec(
        "update division_rank_policies set projection_revision = projection_revision + 1, published_revision = published_revision + 1, member_cursor = 'synthetic-cursor', member_scan_complete = 1, next_member_scan_at = 100, updated_at = 100",
      )
      env.sqlite.exec('update seasons set standings_revision = standings_revision + 1')
      env.sqlite.exec('update rating_maintenance set updated_at = 100')
      env.sqlite.exec("update division_rank_states set pending = 1 where player_id = 'other-player'")
      await env.db.insert(players).values({ id: 'new-player', displayName: 'New Synthetic Player', createdAt: 0 })
      await env.db.insert(divisionRankStates).values({ guildId: 'guild', playerId: 'new-player', nextCheckAt: 0 })
      return env.observation
    })
    expect(report.players.find(row => row.playerId === 'player')?.status).toBe('change')
    expect(report.players.find(row => row.playerId === 'player')?.reasons).not.toContain(
      'source-changed-during-preview',
    )
    expect(report.players.find(row => row.playerId === 'other-player')?.status).toBe('stale')
    expect(report.membershipScopeChanged).toBe(true)
    expect(report.hypotheticalDifferences).toEqual({ players: 1, additions: 1, removals: 1 })
  } finally {
    env.sqlite.close()
  }
})

test('calculation policy, season, and maintenance or writer transitions still invalidate all rows', async () => {
  for (const mutation of [
    "update division_rank_policies set config_json = json_set(config_json, '$.changed', true)",
    'update seasons set starts_at = starts_at + 1',
    "update rating_maintenance set state = 'paused'",
    "insert into rating_mutation_leases values ('writer', 'synthetic-match', 0, 0)",
  ]) {
    const env = await setup()
    try {
      const report = await env.preview(async () => {
        env.sqlite.exec(mutation)
        return env.observation
      })
      expect(report.players[0]?.status).toBe('stale')
      expect(report.players[0]?.reasons).toContain('source-changed-during-preview')
    } finally {
      env.sqlite.close()
    }
  }
})

test('missing state, missing member, incomplete observations and hierarchy failures remain distinct', async () => {
  const env = await setup()
  try {
    env.observation.members.push({ user: { id: 'discovered' }, roles: ['old-broad-role'] })
    let report = await env.preview()
    expect(report.players.find(row => row.playerId === 'discovered')).toMatchObject({
      status: 'incomplete',
      intendedRoleId: 'unranked',
    })
    env.observation.members = []
    expect((await env.preview()).players[0]?.status).toBe('absent')
    env.observation.complete = false
    report = await env.preview()
    expect(report.players[0]?.status).toBe('unavailable')
    expect(report.players[0]?.currentManagedRoleIds).toBeNull()
    env.observation.complete = true
    env.observation.members = [{ user: { id: 'player' }, roles: [role(900)] }]
    env.observation.roles.find(row => row.id === role(1200))!.position = 200
    report = await env.preview()
    expect(report.players[0]?.status).toBe('blocked')
    expect(report.players[0]?.reasons).toContain('role-missing-or-not-manageable')
  } finally {
    env.sqlite.close()
  }
})

test('unsupported or only-prepared policies never use saved roles as fresh intentions', async () => {
  const env = await setup()
  try {
    env.sqlite.exec("update division_rank_policies set version = 'unsupported'")
    let row = (await env.preview()).players[0]!
    expect(row.status).toBe('unavailable')
    expect(row.intendedRoleId).toBeNull()
    env.sqlite.exec(`update division_rank_policies set phase = 'prepared', version = '${OVERALL_RANK_POLICY_VERSION}'`)
    row = (await env.preview()).players[0]!
    expect(row.status).toBe('unavailable')
    expect(row.reasons).toContain('division-maintenance-not-active')
  } finally {
    env.sqlite.close()
  }
})

test('old saved policy results are labelled separately from the fresh effective policy', async () => {
  const env = await setup('best-mode-quality-v1')
  try {
    const oldResult = { ...rank(900), policyVersion: 'best-mode-quality-v1', playerId: 'player' }
    env.sqlite
      .prepare('update division_rank_states set result_json = ?, source_revision = 0, next_check_at = null')
      .run(JSON.stringify(oldResult))
    const row = (await env.preview()).players[0]!
    expect(row.savedIntention).toMatchObject({
      freshness: 'stale-policy',
      policyVersion: 'best-mode-quality-v1',
      matchesFreshIntention: false,
    })
    expect(row.freshRank?.policyVersion).toBe(OVERALL_RANK_POLICY_VERSION)
  } finally {
    env.sqlite.close()
  }
})

test('unranked members with a saved state get a missing Unranked back; members without one are left alone', async () => {
  const env = await setup()
  try {
    env.sqlite.exec(
      'delete from player_ratings; update division_rank_states set result_json = null, desired_role_id = null, applied_role_id = null',
    )
    env.observation.members[0]!.roles = ['unrelated-role']
    env.observation.members.push({ user: { id: 'ordinary-member' }, roles: ['unranked'] })
    const report = await env.preview()
    expect(report.players).toHaveLength(1)
    expect(report.players[0]).toMatchObject({
      playerId: 'player',
      status: 'change',
      inScope: true,
      intendedRoleId: 'unranked',
      addRoleIds: ['unranked'],
      removeRoleIds: [],
    })
  } finally {
    env.sqlite.close()
  }
})

test('read-only adapter rejects mutations before calling the transport', () => {
  const db = createRankPreviewDatabase({
    d1Query: async () => {
      throw new Error('Transport must not be called')
    },
  })
  expect(() => db.insert(players).values({ id: 'x', displayName: 'Synthetic', createdAt: 0 }).run()).toThrow('SELECT')
})

test('Discord scan paginates using GET only and safely reports denied or incomplete reads', async () => {
  const calls: string[] = []
  const request = async (url: string, init: RequestInit) => {
    expect(init.method).toBe('GET')
    calls.push(url)
    let body: unknown = []
    if (url.endsWith('/users/@me')) body = { id: 'bot' }
    else if (url.endsWith('/members/bot')) body = { user: { id: 'bot' }, roles: [] }
    else if (url.endsWith('/members?limit=1000'))
      body = Array.from({ length: 1000 }, (_, i) => ({ user: { id: String(i + 1) }, roles: [] }))
    else if (url.endsWith('&after=1000')) body = [{ user: { id: '1001' }, roles: [] }]
    return Response.json(body)
  }
  const observed = await observeDiscordRanks('guild', 'synthetic-token', request)
  expect(observed.complete).toBe(true)
  expect(observed.members).toHaveLength(1001)
  expect(calls).toHaveLength(5)
  const denied = await observeDiscordRanks(
    'guild',
    'synthetic-token',
    async () => new Response('private response', { status: 403 }),
  )
  expect(denied.complete).toBe(false)
  expect(denied.error).toBe('Discord GET failed (403).')
  expect(JSON.stringify(denied)).not.toContain('private response')
})

test('CLI requires explicit target and remote selection and rejects apply flags', () => {
  expect(rankPreviewOptions(['--target', 'standard', '--remote', '--output', '.local/review.json'])).toEqual({
    target: 'standard',
    output: '.local/review.json',
  })
  for (const args of [
    [],
    ['--remote'],
    ['--target', 'standard', '--output', '.local/review.json'],
    ['--target', 'standard', '--remote', '--output', '.local/review.json', '--execute'],
  ])
    expect(() => rankPreviewOptions(args)).toThrow()
})

test('private output cannot escape .local or replace an existing review', async () => {
  const root = await mkdtemp(join(tmpdir(), 'rank-role-preview-'))
  try {
    await expect(privateRankPreviewOutput('tracked.json', root)).rejects.toThrow('.local')
    await expect(privateRankPreviewOutput('.local/../tracked.json', root)).rejects.toThrow('.local')
    expect(await privateRankPreviewOutput('.local/review.json', root)).toBe(join(root, '.local', 'review.json'))
    await mkdir(join(root, '.local'))
    await writeFile(join(root, '.local', 'review.json'), '{}')
    await expect(privateRankPreviewOutput('.local/review.json', root)).rejects.toThrow('already exists')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
