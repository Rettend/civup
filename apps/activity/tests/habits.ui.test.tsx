import type { CivupPaceSection } from '@civup/analyzer/pace'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor } from '@solidjs/testing-library'
import { For } from 'solid-js'
import { afterEach, beforeEach, expect, test, vi } from 'vite-plus/test'
import { loadRecordedGames, savedHabits, removeGoal } from '../src/client/client/habit-store'
import { createGoalResults, GoalChip, Habits } from '../src/client/client/Habits'
import { PaceReview } from '../src/client/client/PaceReview'
import { duelView } from '../src/client/gallery/fixtures-game'

const speed = 'GAMESPEED_ONLINE'
const native = vi.hoisted(() => ({ invoke: vi.fn(), analyses: [] as { id: string; at: number }[] }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('../src/client/platform/companion', () => ({
  companionState: () => ({ analyses: native.analyses, gamesRevision: native.analyses.length }),
}))
vi.mock('../src/client/client/benchmarks', () => ({
  loadBenchmarks: async () => [],
  benchmarkReferences: async () => [
    {
      cohort: { leader: '*', mode: 'duel', rankBand: null, speed, source: 'archive' },
      metric: 'secondCity',
      turn: null,
      n: 20,
      p25: 22,
      p50: 25,
      p75: 28,
    },
  ],
}))

const section = (index: number, turn: number): CivupPaceSection => ({
  speed,
  mode: 'duel',
  players: [0, 1].map(slot => ({
    slot,
    leader: `LEADER_SAMPLE_${slot}`,
    isHuman: true,
    log: [],
    turns: [],
    timings: { firstSettler: index + 5, secondCity: slot ? 25 : turn },
  })),
})
const turns = [30, 30, 30, 30, 30, 24]
const report = (index: number) => ({
  pace: section(index, turns[index]!),
  players: ['Ana', `Rival ${index}`].map((playerName, slot) => ({ slot, identities: [{ playerName }] })),
})

beforeEach(() => {
  localStorage.clear()
  native.invoke.mockReset().mockImplementation(async (command: string, { id }: { id: string }) =>
    command === 'companion_games'
      ? {
          games: native.analyses.map(({ id }) => ({ reviewId: id, self: 0 })),
          total: native.analyses.length,
          reading: false,
        }
      : JSON.stringify({ report: report(Number(id)) }),
  )
})
afterEach(() => vi.restoreAllMocks())

test('uses the local seat, sets a goal and shows the next game against it', async () => {
  native.analyses = [4, 3, 2, 1, 0].map(index => ({ id: String(index), at: index + 1 }))
  const first = render(() => <Habits />)
  await waitFor(() => expect(screen.getByRole('img', { name: '5 of 5 games' })).toBeVisible())
  await fireEvent.click(screen.getByRole('button', { name: 'Set goal' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Remove goal' })).toBeVisible())
  first.unmount()

  native.analyses = [{ id: '5', at: Date.now() + 60_000 }, ...native.analyses]
  const Goals = (props: { game: number }) => {
    const results = createGoalResults(
      () => section(props.game, turns[props.game]!),
      () => 0,
    )
    return <For each={results()}>{({ goal, game }) => <GoalChip goal={goal} value={game.value} hit={game.hit} />}</For>
  }
  const chips = render(() => (
    <>
      <Goals game={5} />
      <Goals game={4} />
    </>
  ))
  await waitFor(() => expect(screen.getByRole('img', { name: 'Goal: Second city T24, target T25' })).toBeVisible())
  expect(screen.getAllByRole('img', { name: /^Goal:/ })).toHaveLength(1)
  chips.unmount()

  const duel = duelView()
  const view = { ...duel, pace: section(5, 24), subjects: duel.subjects.map((subject, slot) => ({ ...subject, slot })) }
  window.history.replaceState(null, '', '/game')
  const Review = () => <PaceReview view={view} cursor={60} search={{}} update={() => {}} />
  const Router = createRouter({ routes: [{ path: '/game', component: Review }] })
  const page = render(() => <Router />)
  await waitFor(() => {
    const goal = screen.getByRole('img', { name: 'Goal: Second city T24, target T25' })
    expect(goal.closest('dd')?.previousElementSibling?.textContent).toBe('Went well')
  })
  page.unmount()

  render(() => <Habits />)
  await waitFor(() => expect(screen.getByRole('img', { name: '1 of 4 games' })).toBeVisible())
  await fireEvent.click(screen.getByRole('button', { name: 'Remove goal' }))
  await waitFor(() => expect(screen.getByRole('button', { name: 'Set goal' })).toBeVisible())
  await fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Set goal' })).toBeNull())
})

test('older analyses use review ids beyond the visible page and skip games without a seat', async () => {
  const games = Array.from({ length: 65 }, (_, index) => ({ reviewId: `game-${index}`, self: index === 63 ? null : 1 }))
  const analyses = [
    { id: 'game-63', at: 1 },
    { id: 'game-64', at: 2 },
  ]
  native.invoke.mockImplementation(async (command: string, { limit }: { limit: number }) =>
    command === 'companion_games'
      ? { games: games.slice(0, limit), total: games.length, reading: false }
      : JSON.stringify({ report: report(2) }),
  )
  const [first, second] = await Promise.all([loadRecordedGames(analyses, 44), loadRecordedGames([...analyses], 44)])
  expect(first).toEqual(second)
  expect(first.map(game => [game.id, game.leader])).toEqual([['game-64', 'LEADER_SAMPLE_1']])
  expect(native.invoke.mock.calls.filter(([cmd]) => cmd === 'companion_games')).toHaveLength(2)
  expect(native.invoke).not.toHaveBeenCalledWith('companion_analysis', { id: 'game-63' })
})

test('old preferences retain goals and dismissals and drop names on the next save', () => {
  const key = 'civup.habits.local'
  const goals = [
    { metric: 'secondCity', turn: null, mode: 'duel', speed, acceptedAt: 5, before: [], target: 22, from: 30 },
  ]
  const dismissed = [{ id: 'firstBuilder', mode: 'duel', speed, at: 1 }]
  localStorage.setItem(key, JSON.stringify({ names: ['Ana'], goals, dismissed }))
  expect(savedHabits()).toEqual({ goals, dismissed })
  removeGoal(savedHabits().goals[0]!)
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ goals: [], dismissed })
})
