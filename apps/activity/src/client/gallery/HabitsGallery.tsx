import type { AcceptedGoal, OwnGame } from '../client/habit-model'
import { useParams } from '@solidjs/router'
import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import { benchmarkReferences } from '../client/benchmarks'
import { comparableGames, findHabits, goalProgress, judgeGame, proposeGoals } from '../client/habit-model'
import { GoalChip, HabitsView } from '../client/Habits'
import { bundledBenchmarks } from './fixtures-game'
import '../client/client.css'
import '../client/settings.css'

type References = Awaited<ReturnType<typeof benchmarkReferences>>
const LEADERS = ['LEADER_GITARJA', 'LEADER_PERICLES', 'LEADER_SEONDEOK', 'LEADER_HOJO', 'LEADER_YONGLE']
/** Each measure as a share of the typical value, game by game. Null is a game where it was not recorded. */
const SHARES: [metric: string, turn: number | null, shares: (number | null)[]][] = [
  ['secondCity', null, [1.3, 1.2, 1.0, 1.25, 1.35, 0.9, 1.2, 1.3, 1.15, null, 1.4, 1.2, 1.0, 1.2]],
  ['mines', 50, [0.3, 0.5, 0.4, 0.6, 1.0, 0.2, 0.5, 0.4, 0.7, 0.5, 0.3, 1.2, 0.4, 0.5]],
  ['campus', null, [0.8, 0.85, 1.0, 0.8, 0.75, 0.9, 1.1, 0.8, 0.85, 0.8, 1.0, 0.7, 0.8, 0.85]],
  ['productionPerCitizen', 50, [0.8, 0.85, 1.0, 0.9, null, 0.8, 1.1, 0.85, 0.8, 0.9, 1.0, 0.8, 0.85, 0.9]],
  ['builderChargesUsed', 30, [1.5, 1.5, 1, 2, 1.5, 1, 1.5, 2, 1, 1.5, 1.5, 1, 2, 1.5]],
]
const DAY = 86_400_000

function games(count: number, references: References): OwnGame[] {
  return Array.from({ length: count }, (_, index) => ({
    id: String(index),
    key: String(index),
    at: (index + 1) * DAY,
    leader: LEADERS[index % LEADERS.length]!,
    mode: 'squad' as const,
    speed: 'GAMESPEED_ONLINE',
    values: SHARES.flatMap(([metric, turn, shares]): OwnGame['values'] => {
      const typical = references.find(
        row =>
          row.metric === metric &&
          row.turn === turn &&
          row.cohort.mode === 'squad' &&
          row.cohort.speed === 'GAMESPEED_ONLINE',
      )?.p50
      const share = shares[index]
      if (typical == null || share == null) return []
      const value = typical * share
      return [[metric, turn, metric === 'productionPerCitizen' ? value : Math.round(value)]]
    }),
  }))
}

/** The shared typical values as if they came from this leader's games, since team games only use those. */
const ownReferences = (references: References, leader: string): References =>
  references.flatMap(row => (row.cohort.leader === '*' ? [{ ...row, cohort: { ...row.cohort, leader } }] : []))

const goal = (value: Partial<AcceptedGoal>): AcceptedGoal => ({
  metric: 'mines',
  turn: 50,
  mode: 'squad',
  speed: 'GAMESPEED_ONLINE',
  target: 5,
  from: 4,
  before: [],
  acceptedAt: 10.5 * DAY,
  ...value,
})

export default function HabitsGallery() {
  const params = useParams<{ state?: string }>()
  const [references, setReferences] = createSignal<References | null>(null)
  createEffect(
    () => undefined,
    () => void benchmarkReferences().then(setReferences),
  )
  return (
    <div class="cu-page client-saves">
      <Show when={references()}>
        {rows => {
          const list = createMemo(() => comparableGames(games(params.state === 'few' ? 3 : 14, rows())))
          const judged = createMemo(() =>
            list().map(game =>
              judgeGame(game, {
                benchmarks: bundledBenchmarks(game.leader, 'squad'),
                references: ownReferences(rows(), game.leader),
              }),
            ),
          )
          const goals = () =>
            params.state === 'goals'
              ? [goal({}), goal({ metric: 'campus', turn: null, target: 40, from: 46, acceptedAt: 9.5 * DAY })].map(
                  value => ({ goal: value, progress: goalProgress(value, list()) }),
                )
              : []
          return (
            <>
              <HabitsView
                mode="squad"
                judged={judged()}
                goals={goals()}
                proposals={goals().length ? [] : proposeGoals(findHabits(judged()), list(), [], [])}
                onAccept={() => {}}
                onDismiss={() => {}}
                onRemove={() => {}}
              />
              <Show when={params.state === 'goals'}>
                <span class="cu-kws">
                  <GoalChip goal={goal({})} value={6} hit />
                  <GoalChip goal={goal({ metric: 'secondCity', turn: null, target: 28 })} value={31} hit={false} />
                </span>
              </Show>
            </>
          )
        }}
      </Show>
    </div>
  )
}
