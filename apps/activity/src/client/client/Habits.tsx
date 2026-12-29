// What repeats in the player's recent games, and up to two goals to change it.
import type { AcceptedGoal, Goal, GoalProgress, Habit, JudgedGame, Measure, OwnGame } from './habit-model'
import type { MessageKey } from './i18n'
import type { CivupPaceSection } from '@civup/analyzer/pace'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Button } from '../components/ui/Button'
import { IconButton } from '../components/ui/IconButton'
import { CivIcon, DeltaChip, RefBar } from '../components/viz'
import { companionState } from '../platform/companion'
import {
  comparableGames,
  findHabits,
  GOAL_HITS,
  GOAL_WINDOW,
  goalGames,
  goalProgress,
  judgeGame,
  measureIcon,
  measureId,
  MIN_HABIT_GAMES,
  paceGameKey,
  proposeGoals,
} from './habit-model'
import { acceptGoal, dismissGoal, habitBenchmarks, loadRecordedGames, removeGoal, savedHabits } from './habit-store'
import { t } from './i18n'
import { formatStatistic } from './StatisticsChart'
import './habits.css'

const MAX_BAD = 4
const MAX_GOOD = 3

const LABELS = {
  firstSettler: 'stats_timing_first_settler',
  secondCity: 'stats_timing_second_city',
  thirdCity: 'stats_timing_third_city',
  firstBuilder: 'stats_timing_first_builder',
  firstDistrict: 'stats_timing_first_district',
  currency: 'stats_timing_currency',
  campus: 'stats_timing_campus',
  library: 'stats_timing_library',
  university: 'stats_timing_university',
  tier2Government: 'stats_timing_tier2_government',
  governmentPlaza: 'stats_timing_government_plaza',
  industrialization: 'stats_timing_industrialization',
  goldenAge1: 'stats_timing_golden_age',
  production: 'stats_keyword_production',
  food: 'stats_keyword_food',
  science: 'stats_keyword_science',
  culture: 'stats_keyword_culture',
  cities: 'stats_keyword_cities',
  mines: 'stats_keyword_mines',
  buildersBuilt: 'stats_keyword_builders',
  productionPerCitizen: 'stats_keyword_production_per_citizen',
  builderChargesUsed: 'stats_keyword_builder_charges',
} as const satisfies Record<string, MessageKey>

const measureName = ({ metric }: Measure) => (metric in LABELS ? t(LABELS[metric as keyof typeof LABELS]) : metric)
const measureTurn = ({ metric, turn }: Measure) =>
  turn == null ? null : metric === 'builderChargesUsed' ? `T${turn - 9}–${turn}` : `T${turn}`
const round = (value: number) => Math.round(value * 10) / 10
const valueText = ({ turn }: Measure, value: number) =>
  turn == null ? `T${formatStatistic(Math.round(value))}` : formatStatistic(round(value))

const modeName = (mode: OwnGame['mode']) =>
  t(mode === 'duel' ? 'stats_duel' : mode === 'duo' ? 'stats_duo' : mode === 'squad' ? 'stats_squad' : 'stats_pace_ffa')

function MeasureLabel(props: { measure: Measure }) {
  return (
    <span class="hb-label">
      <span class="hb-name">{measureName(props.measure)}</span>
      <Show when={measureTurn(props.measure)}>{turn => <span class="hb-turn cu-num">{turn()}</span>}</Show>
    </span>
  )
}

export function HabitsView(props: {
  mode: OwnGame['mode']
  /** The compared games, newest first. */
  judged: readonly JudgedGame[]
  goals: readonly { goal: AcceptedGoal; progress: GoalProgress }[]
  proposals: readonly Goal[]
  onAccept: (goal: Goal) => void
  onDismiss: (goal: Goal) => void
  onRemove: (goal: AcceptedGoal) => void
}) {
  const habits = createMemo(() => findHabits(props.judged))
  const shown = () => [
    ...habits()
      .filter(habit => habit.tone === 'bad')
      .slice(0, MAX_BAD),
    ...habits()
      .filter(habit => habit.tone === 'good')
      .slice(0, MAX_GOOD),
  ]
  const enough = () => props.judged.length >= MIN_HABIT_GAMES
  const comparable = () => {
    const ids = new Set(props.judged.flatMap(entry => [...entry.marks.keys()]))
    return [...ids].some(id => props.judged.filter(entry => entry.marks.has(id)).length >= MIN_HABIT_GAMES)
  }
  return (
    <section class="hb" aria-label={t('habits_title')}>
      <header class="hb-head">
        <h2>{t('habits_title')}</h2>
        <span class="hb-muted cu-num">
          {modeName(props.mode)}
          <Show when={enough()}>
            {' '}
            <span class="ml-1">{t('stats_pace_games_count', { count: String(props.judged.length) })}</span>
          </Show>
        </span>
      </header>
      <Show when={props.goals.length || props.proposals.length}>
        <div class="hb-goals">
          <For each={props.goals}>
            {entry => (
              <GoalCard
                goal={entry.goal}
                progress={entry.progress}
                otherMode={entry.goal.mode !== props.mode}
                onRemove={() => props.onRemove(entry.goal)}
              />
            )}
          </For>
          <For each={props.proposals}>
            {goal => (
              <ProposalCard goal={goal} onAccept={() => props.onAccept(goal)} onDismiss={() => props.onDismiss(goal)} />
            )}
          </For>
        </div>
      </Show>
      <Show
        when={enough()}
        fallback={
          <p class="hb-few">
            <span class="hb-dots" aria-hidden="true">
              <For each={Array.from({ length: MIN_HABIT_GAMES }, (_, index) => index < props.judged.length)}>
                {played => <i data-played={played || undefined} />}
              </For>
            </span>
            <span class="cu-num">
              {props.judged.length}/{MIN_HABIT_GAMES}
            </span>
            <span class="hb-muted">{t('habits_after_games', { count: String(MIN_HABIT_GAMES) })}</span>
          </p>
        }
      >
        <Show
          when={shown().length}
          fallback={
            <p class="hb-muted">
              {comparable() ? t('habits_none', { count: String(props.judged.length) }) : t('stats_pace_no_games')}
            </p>
          }
        >
          <ul class="hb-list">
            <For each={shown()}>{habit => <HabitRow habit={habit} />}</For>
          </ul>
        </Show>
      </Show>
    </section>
  )
}

function HabitRow(props: { habit: Habit }) {
  const count = () => t('habits_share', { hits: String(props.habit.hits), games: String(props.habit.games) })
  return (
    <li class="hb-row" data-tone={props.habit.tone}>
      <CivIcon id={measureIcon(props.habit)} size={26} />
      <MeasureLabel measure={props.habit} />
      <span class="hb-dots" role="img" aria-label={count()}>
        <For each={props.habit.marks}>{mark => <i data-tone={mark?.tone ?? 'none'} />}</For>
      </span>
      <span class="hb-share cu-num" aria-hidden="true">
        {props.habit.hits}/{props.habit.games}
      </span>
      <strong class="hb-value cu-num">{valueText(props.habit, props.habit.value)}</strong>
      <RefBar
        value={props.habit.value}
        median={props.habit.median}
        tone={props.habit.tone}
        higherIsBetter={props.habit.turn != null}
      />
      <span class="hb-typical cu-num">
        {t('stats_pace_typical')} {valueText(props.habit, props.habit.median)}
      </span>
      <DeltaChip value={round(props.habit.value - props.habit.median)} tone={props.habit.tone} />
    </li>
  )
}

function GoalTarget(props: { goal: Goal }) {
  return (
    <span class="hb-target cu-num">
      <span class="i-ph-target" aria-hidden="true" />
      {valueText(props.goal, props.goal.target)}
    </span>
  )
}

function ProposalCard(props: { goal: Goal; onAccept: () => void; onDismiss: () => void }) {
  return (
    <article class="hb-goal" data-state="proposed">
      <CivIcon id={measureIcon(props.goal)} size={36} />
      <div class="hb-goal-body">
        <MeasureLabel measure={props.goal} />
        <span class="hb-step cu-num">
          <span class="hb-muted">{valueText(props.goal, props.goal.from)}</span>
          <span class="i-ph-arrow-right" aria-hidden="true" />
          <GoalTarget goal={props.goal} />
        </span>
      </div>
      <span class="hb-muted cu-num">{t('habits_share', { hits: String(GOAL_HITS), games: String(GOAL_WINDOW) })}</span>
      <Button variant="secondary" size="sm" onClick={() => props.onAccept()}>
        {t('habits_set_goal')}
      </Button>
      <IconButton label={t('habits_dismiss')} size="sm" onClick={() => props.onDismiss()}>
        <span class="i-ph-x" aria-hidden="true" />
      </IconButton>
    </article>
  )
}

function GoalCard(props: {
  goal: AcceptedGoal
  progress: GoalProgress
  /** Names the goal's mode when the habits below are from another one. */
  otherMode: boolean
  onRemove: () => void
}) {
  const top = () => Math.max(props.goal.target, ...props.progress.games.map(game => game.value), 1) * 1.1
  const height = (value: number) => `${Math.max(4, (value / top()) * 100)}%`
  const slots = () => {
    const { games } = props.progress
    return Array.from({ length: GOAL_WINDOW }, (_, index) => games[index] ?? null)
  }
  const share = () => t('habits_share', { hits: String(props.progress.hits), games: String(GOAL_HITS) })
  return (
    <article class="hb-goal" data-state={props.progress.reached ? 'reached' : 'active'}>
      <CivIcon id={measureIcon(props.goal)} size={36} />
      <div class="hb-goal-body">
        <MeasureLabel measure={props.goal} />
        <span class="hb-step">
          <GoalTarget goal={props.goal} />
          <Show when={props.otherMode}>
            <span class="hb-muted">{modeName(props.goal.mode)}</span>
          </Show>
        </span>
      </div>
      <div class="hb-bars" role="img" aria-label={share()}>
        <span class="hb-bars-target" style={{ bottom: `calc(14px + (100% - 14px) * ${props.goal.target / top()})` }} />
        <For each={slots()}>
          {game => (
            <span class="hb-bar" data-hit={game ? String(game.hit) : undefined}>
              <span class="hb-bar-track">
                <i style={{ height: game ? height(game.value) : '4%' }} />
              </span>
              <span class="cu-num">{game ? valueText(props.goal, game.value) : ''}</span>
            </span>
          )}
        </For>
      </div>
      <span class="hb-count cu-num" aria-hidden="true">
        <Show when={props.progress.reached} fallback={<>{`${props.progress.hits}/${GOAL_HITS}`}</>}>
          <span class="i-ph-check-circle-fill" />
        </Show>
      </span>
      <IconButton label={t('habits_remove_goal')} size="sm" onClick={() => props.onRemove()}>
        <span class="i-ph-x" aria-hidden="true" />
      </IconButton>
    </article>
  )
}

function useRecordedGames(wanted: () => boolean) {
  const [games, setGames] = createSignal<OwnGame[]>([])
  createEffect(
    () => {
      const state = wanted() && companionState()
      return state ? { games: loadRecordedGames(state.analyses ?? [], state.gamesRevision ?? 0) } : null
    },
    request => {
      if (!request) return
      let current = true
      void request.games.then(
        list => {
          if (current) setGames(list)
        },
        error => console.error('Recorded games could not be read', error),
      )
      return () => {
        current = false
      }
    },
  )
  return games
}

/** The player's habits and goals, from the games analysed on this computer. */
export function Habits() {
  const games = useRecordedGames(() => true)
  const recent = createMemo(() => comparableGames(games()))
  const [judged, setJudged] = createSignal<JudgedGame[] | null>(null)
  createEffect(recent, list => {
    let current = true
    if (!list.length) {
      setJudged(null)
      return
    }
    void habitBenchmarks(list)
      .then(data => {
        if (current) setJudged(list.map(game => judgeGame(game, data(game))))
      })
      .catch(error => console.error('Habits could not be compared', error))
    return () => {
      current = false
    }
  })
  return (
    <Show when={judged()}>
      {list => (
        <HabitsView
          mode={list()[0]!.game.mode}
          judged={list()}
          goals={savedHabits().goals.map(goal => ({ goal, progress: goalProgress(goal, games()) }))}
          proposals={proposeGoals(
            findHabits(list()),
            list().map(entry => entry.game),
            savedHabits().goals,
            savedHabits().dismissed,
          )}
          onAccept={goal => acceptGoal(goal, games())}
          onDismiss={dismissGoal}
          onRemove={removeGoal}
        />
      )}
    </Show>
  )
}

/** The player's goals that were set before this game, each with how the game did. */
export function createGoalResults(section: () => CivupPaceSection, slot: () => number) {
  const goals = () => savedHabits().goals
  const games = useRecordedGames(() => goals().length > 0)
  return createMemo(() => {
    const key = paceGameKey(section(), slot())
    return goals().flatMap(goal => {
      const game = goalGames(goal, games()).find(entry => entry.key === key)
      return game ? [{ goal, game }] : []
    })
  })
}

export function GoalChip(props: { goal: Goal; value: number; hit: boolean }) {
  return (
    <span
      class="cu-kw hb-chip cu-num"
      data-tone={props.hit ? 'good' : 'bad'}
      data-goal={measureId(props.goal)}
      role="img"
      aria-label={t('habits_goal_result', {
        what: [measureName(props.goal), measureTurn(props.goal)].filter(Boolean).join(' '),
        value: valueText(props.goal, props.value),
        target: valueText(props.goal, props.goal.target),
      })}
    >
      <span class="i-ph-target" aria-hidden="true" />
      <CivIcon id={measureIcon(props.goal)} size={15} />
      {valueText(props.goal, props.value)}
      <span class={props.hit ? 'i-ph-check-bold' : 'i-ph-x-bold'} aria-hidden="true" />
    </span>
  )
}
