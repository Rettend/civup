import type { QueryAnswers, QueryError } from './query-types.ts'
import { expect, test } from 'bun:test'
import { runInNewContext } from 'node:vm'
import { benchmarkFixture } from './benchmark.fixture.ts'
import { CIVUP_ANALYSIS_METRICS } from './postgame-types.ts'
import { queryFixture } from './query.fixture.ts'
import { query } from './query.ts'

const comparisons = benchmarkFixture()

test('a build without benchmarks has no comparison rows or review gaps', async () => {
  const empty = { series: [], references: [] }
  const rows = await query(
    JSON.stringify({ tool: 'benchmarks', input: { mode: 'squad', metrics: ['production'] } }),
    empty,
  )
  expect(JSON.parse(rows)).toEqual({ rows: [], next: null })
  const request = { tool: 'review', input: { game: '1' }, report: queryFixture(), ownerSlot: 0 }
  expect(JSON.parse(await query(JSON.stringify(request), empty)).gaps).toBeNull()
})

async function ask<T extends keyof QueryAnswers>(
  tool: T,
  input: unknown,
  extra: Record<string, unknown> = {},
): Promise<QueryAnswers[T]> {
  const text = await query(JSON.stringify({ tool, input, ...extra }), comparisons)
  expect(Buffer.byteLength(text)).toBeLessThan(200_000)
  expect(text).not.toMatch(/76561198000000000|123456789|987654321|private|b{64}|itemHash|sha256|steamId|mods/i)
  const data = JSON.parse(text)
  expect(data.error).toBeUndefined()
  return data
}
const game = '1'
test('a stored review uses the supplied owner and result, the visible net gold and recorded milestones', async () => {
  const report = queryFixture()
  const review = await ask(
    'review',
    { game },
    { report: { report, rankedAttempt: 'private' }, ownerSlot: 0, result: { winnerSlots: [0, 2, 4] } },
  )
  expect(review).toMatchObject({
    map: 'Seven Seas',
    mode: 'squad',
    checkpoints: [25, 50, 60],
    ownerSlot: 0,
    result: { winnerSlots: [0, 2, 4] },
  })
  expect(review.players[0]).toMatchObject({
    team: 0,
    leader: 'LEADER_TRAJAN',
    values: { goldIncome: [6, 6, 6] },
    milestones: { secondCity: 13, firstBuilder: null },
  })
  expect(review.firstCaptures[0]).toMatchObject({ turn: 12, player: 1, previousOwner: 0 })
  expect(review.firstWonders[0]?.item).toBe('BUILDING_PYRAMIDS')
  expect(review.gaps?.some(g => g.n >= 10 && g.games.leader === 'LEADER_TRAJAN')).toBe(true)
  expect(review.missing).toContain('combat')
  delete report.pace
  const unknown = await ask('review', { game }, { report })
  expect(unknown).toMatchObject({ ownerSlot: null, result: null, gaps: null, mode: null })
  expect(unknown.players[0]?.milestones).toBeNull()
})

test('turns align sparse columns without carrying a value over a missing observation', async () => {
  const report = queryFixture()
  report.players[0]!.values.science = [2, null, 4, ...Array.from({ length: 57 }, () => 5)]
  const data = await ask('turns', { game, players: [0], metrics: ['science', 'treasury'], from: 1, to: 3 }, { report })
  expect(data).toEqual({
    turns: [1, 2, 3],
    players: [{ slot: 0, columns: { science: [2, null, 4], treasury: [0, 0, 0] } }],
    next: null,
  })
})
test('wide turn answers resume at the next recorded turn under the byte limit', async () => {
  const report = queryFixture(12, 180)
  const input = { game, metrics: Object.keys(CIVUP_ANALYSIS_METRICS), from: 1, to: 180 }
  const a = await ask('turns', input, { report })
  expect(a.next).toBe(a.turns.length)
  const b = await ask('turns', { ...input, cursor: a.next }, { report })
  expect(b.turns[0]).toBe(a.turns.at(-1)! + 1)
  expect(b.players[0]?.columns.cities).toHaveLength(b.turns.length)
})
test('events filter before paging, resolve known items and include incoming trades', async () => {
  const report = queryFixture()
  const input = { game, players: [0], from: 6, to: 25, kinds: ['techCompleted', 'trade', 'wonder'], limit: 2 }
  const first = await ask('events', input, { report })
  expect(first.events).toMatchObject([
    { item: 'TECH_POTTERY', boosted: true },
    { kind: 'trade', player: 1, to: 0, amount: 20 },
  ])
  const last = await ask('events', { ...input, cursor: first.next }, { report })
  expect(last.events).toEqual([
    { kind: 'cityBuiltItemCompleted', turn: 25, player: 0, wonder: true, item: 'BUILDING_PYRAMIDS' },
  ])
  expect(last.next).toBeNull()
  expect((await ask('events', { game, kinds: ['capture'], from: 13 }, { report })).events).toEqual([])
})
test('a missing leader falls back to the same mode and army group, with sample counts', async () => {
  const input = {
    mode: 'duel',
    leader: 'LEADER_EXAMPLE',
    army: 'war',
    from: 60,
    to: 61,
    metrics: ['production'],
    limit: 1,
  }
  const a = await ask('benchmarks', input)
  expect(a.rows[0]?.metrics.production?.games).toMatchObject({ leader: '*', mode: 'duel', army: 'war' })
  expect(a.rows[0]?.metrics.production?.n).toBeGreaterThanOrEqual(10)
  expect(a.next).toBe(1)
  const b = await ask('benchmarks', { ...input, cursor: a.next })
  expect(b.rows[0]?.turn).toBe(61)
  expect(b.next).toBeNull()
})
test('docs ranks partial questions, splits metric names and lists topics on a miss', async () => {
  const search = async (phrase: string) => (await ask('docs', { query: phrase })).pages
  expect((await search('How do I compare my last five games?'))[0]?.topic).toBe('example-scripts')
  expect((await search('Why did I fall behind in this game?'))[0]?.topic).toBe('example-scripts')
  for (const term of ['damageDealtUnits', 'DAMAGE DEALT UNIT', 'damagedealtunits'])
    expect((await search(`Could you explain ${term}?`))[0]?.topic).toBe('metrics')

  const ranked = await search('production median unknownword')
  expect(ranked[0]?.topic).toBe('example-scripts')
  expect(ranked.map(p => p.topic)).toContain('metrics')
  for (const phrase of ['product', 'how do I']) {
    const fallback = await search(phrase)
    expect(fallback.map(p => p.topic)).toEqual(['start-here'])
    for (const page of await search('')) expect(fallback[0]?.text).toContain(page.topic)
  }
  expect((await ask('docs', { query: '', limit: 1 })).next).toBe(1)
})

test('limits gives player advice for each desktop error', async () => {
  const codes =
    'invalid_request game_in_progress close_civ_first sign_in_required still_working busy cancelled timeout unavailable statistics_unavailable analysis_failed invalid_report query_failed answer_too_large no_files storage_failed storage_full export_failed'.split(
      ' ',
    )
  const limits = (await ask('docs', { query: 'errors' })).pages.find(p => p.topic === 'limits')!
  const lines = limits.text.split('\n')
  for (const code of codes) {
    const advice = lines.filter(line => line.startsWith(`- \`${code}\`: `))
    expect(advice).toHaveLength(1)
    expect(advice[0]).toMatch(/: .+\..+\./)
  }
  expect(limits.text).toContain('`field` against `allowed`')
})

test('published examples run against the analyzer with desktop game listing, leader conversion and pending status simulated', async () => {
  const page = (await ask('docs', { query: 'example scripts' })).pages.find(p => p.topic === 'example-scripts')!
  const scripts = [...page.text.matchAll(/```js\n([\s\S]*?)```/g)].map(m => m[1]!)
  expect(scripts).toHaveLength(4)
  const report = queryFixture()
  const players = report.players.map(({ slot }) => ({
    slot,
    name: `Player ${slot}`,
    team: slot % 2,
    civilization: null,
    leader: slot === 0 ? 'rome-trajan' : `LEADER_EXAMPLE_${slot}`,
  }))
  const games = Array.from({ length: 5 }, (_, i) => ({
    id: String(i + 1),
    name: `Game ${i + 1}`,
    date: Date.UTC(2026, 0, 5 - i),
    lastTurn: 60,
    map: 'Seven_Seas.lua',
    players,
    ownerSlot: 0,
    leader: 'rome-trajan',
    mode: 'squad',
    matchId: i === 1 ? null : `match-${i + 1}`,
    result: i === 1 ? null : { winnerSlots: i % 2 ? [1, 3, 5] : [0, 2, 4] },
    practice: false,
    reviewReady: i !== 2,
  }))
  const leftOut = { inProgress: 0, tooRecent: 1, unavailable: 0 }
  let pending = false
  let reviewing = false
  const calls: string[] = []
  const api = {
    games(input: unknown) {
      calls.push('games')
      expect(input).toEqual({ limit: 5 })
      return { games, leftOut, next: null }
    },
    async review(input: { game: string }) {
      expect(reviewing).toBe(false)
      reviewing = true
      calls.push(input.game)
      try {
        const row = games.find(g => g.id === input.game)!
        if (pending) return { error: 'busy' }
        if (!row.reviewReady) {
          pending = true
          return { error: 'still_working' }
        }
        const review = await ask('review', input, { report, ownerSlot: row.ownerSlot, result: row.result })
        review.players[row.ownerSlot]!.leader = row.leader
        return review
      } finally {
        reviewing = false
      }
    },
    turns(input: unknown) {
      return ask('turns', input, { report })
    },
    events(input: Record<string, unknown>) {
      return ask('events', { ...input, limit: 1 }, { report })
    },
    async benchmarks(input: Record<string, unknown>) {
      if (!('leader' in input)) return ask('benchmarks', input)
      expect(input.leader).toBe('rome-trajan')
      const answer = await ask('benchmarks', { ...input, leader: 'LEADER_TRAJAN' })
      for (const row of answer.rows) {
        const gamesUsed = row.metrics.production?.games
        if (gamesUsed?.leader === 'LEADER_TRAJAN') gamesUsed.leader = 'rome-trajan'
      }
      return answer
    },
  }
  const run = (index: number, leader: string | null = null) =>
    runInNewContext(`(async () => {${scripts[index]}\n})()`, {
      tools: { civup: api },
      game,
      slot: 0,
      mode: 'squad',
      leader,
    })
  const comparison = await run(0)
  expect(calls).toEqual(['games', '1', '2', '3', '4', '5'])
  expect(comparison.leftOut).toEqual(leftOut)
  expect(comparison.notReady).toEqual(games.slice(2).map(({ id, name }) => ({ id, name })))
  expect(comparison.games.map((row: { name: string }) => row.name)).toEqual(['Game 1', 'Game 2'])
  const expected = await ask('review', { game }, { report, ownerSlot: 0 })
  const gaps = expected.gaps!.filter(g => g.tone === 'bad').slice(0, 3)
  expect(gaps.length).toBeGreaterThan(0)
  expect(comparison.games[0]).toEqual({
    name: 'Game 1',
    date: Date.UTC(2026, 0, 5),
    leader: 'rome-trajan',
    ownerSlot: 0,
    mode: 'squad',
    result: { winnerSlots: [0, 2, 4] },
    checkpoints: expected.checkpoints,
    values: expected.players[0]!.values,
    gaps,
  })
  expect(comparison.games[1].result).toBeNull()
  expect(comparison.recurring).toEqual(Object.fromEntries(gaps.map(g => [g.metric, 2])))
  pending = false
  const why = await run(1)
  expect(calls.at(-1)).toBe(game)
  expect(why.setbacks.length).toBeGreaterThan(0)
  expect(why.values.goldIncome).toEqual([6, 6, 6])
  expect(why.captures[0].turn).toBe(12)
  for (const leader of [null, 'rome-trajan']) {
    expect(await run(2, leader)).toMatchObject({
      cityProduction: 61,
      comparison: { games: { leader: leader ?? '*' } },
    })
  }

  expect(await run(3)).toMatchObject([{ turn: 12 }, { turn: 25 }])
})
test('malformed requests return fixed errors without echoing the input', async () => {
  const report = queryFixture()
  const error = async (tool: string, input: unknown, stored: unknown = report): Promise<QueryError> =>
    JSON.parse(await query(JSON.stringify({ tool, input, report: stored })))
  expect(await query('private')).toBe('{"error":"invalid_json"}')
  expect(await error('turns', { game, metrics: ['science'] })).toMatchObject({ error: 'invalid_range' })
  expect(await error('turns', { game, metrics: ['private'], from: 1, to: 2 })).toMatchObject({
    error: 'unknown_metric',
    message: expect.stringContaining('science'),
  })
  expect(await error('benchmarks', { mode: 'duo', metrics: ['private'] })).toMatchObject({
    error: 'unknown_metric',
    message: expect.stringContaining('militaryStrength'),
  })
  expect(await error('events', { game, kinds: ['private'] })).toMatchObject({ error: 'unknown_kind' })
  expect(await error('events', { game, players: [42] })).toEqual({ error: 'unknown_player' })
  expect(await error('review', { game }, { report: 'private' })).toEqual({ error: 'invalid_report' })
})
