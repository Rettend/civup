import type { AnalysisSubject } from './analysis-view'
import { createMemo, For, Show } from 'solid-js'
import { Tooltip } from '../components/ui/Tooltip'
import { niceTicks } from '../components/viz/Charts'
import { t } from './i18n'
import { gameLevel } from './rank-names'
import { ScoreMark } from './ScoreMark'
import './player-rating.css'

export type RatingPart = 'economy' | 'timing' | 'fighting' | 'expansion' | 'front'
export type RatingLabel = 'MVP' | 'ACE'
export interface PlayerRating {
  slot: number
  /** Null when the game ended too early to rate. */
  score: number | null
  /** Whole points that add up to the score minus 50. */
  parts: Record<RatingPart, number> | null
}
export interface GameRating {
  ratings?: readonly PlayerRating[]
  labels?: ReadonlyMap<number, RatingLabel>
}

/** Which games show a rating, by the mode in the page header. */
export const ratingShown = (mode: string | null) => /^[1-9]v[1-9]$/.test(mode ?? '')

const START = 50
const PARTS: { key: RatingPart; icon: string; label: () => string }[] = [
  { key: 'economy', icon: 'i-ph:factory-fill', label: () => t('stats_rating_economy') },
  { key: 'timing', icon: 'i-ph:hourglass-medium-fill', label: () => t('stats_rating_timing') },
  { key: 'fighting', icon: 'i-ph:sword-fill', label: () => t('stats_rating_fighting') },
  { key: 'expansion', icon: 'i-ph:flag-fill', label: () => t('stats_rating_expansion') },
  { key: 'front', icon: 'i-ph:shield-fill', label: () => t('stats_rating_front') },
]
const LABEL_ICONS = { MVP: 'i-ph:crown-simple-fill', ACE: 'i-ph:star-fill' }

function rated(rating: GameRating | null | undefined) {
  return (rating?.ratings ?? []).flatMap(({ slot, score, parts }) =>
    score == null || !parts ? [] : [{ slot, score, parts, label: rating?.labels?.get(slot) }],
  )
}
export const ratingOf = (rating: GameRating | null | undefined, subject: AnalysisSubject | null) =>
  rated(rating).find(player => player.slot === subject?.slot)

function ratingSteps(parts: Record<RatingPart, number>) {
  let at = START
  return PARTS.map(part => {
    const from = at
    at += parts[part.key]
    return { ...part, points: parts[part.key], from, to: at }
  })
}

export const signed = (points: number) => `${points > 0 ? '+' : points < 0 ? '−' : ''}${Math.abs(points)}`

/** A player's score next to their name, or a lock until the vote is answered or skipped. */
export function RatingChip(props: { rating?: GameRating | null; subject: AnalysisSubject; hidden?: boolean }) {
  return (
    <Show when={ratingOf(props.rating, props.subject)}>
      {player => (
        <span class="rt-chip cu-num">
          <Show when={!props.hidden} fallback={<span class="i-ph:lock-simple-fill" aria-hidden="true" />}>
            <Show when={player().label}>
              {label => (
                <span class="rt-chip-label" data-label={label()}>
                  <span class={LABEL_ICONS[label()]} aria-hidden="true" />
                </span>
              )}
            </Show>
            <ScoreMark score={player().score} size="chip" />
          </Show>
        </span>
      )}
    </Show>
  )
}

/** How the selected player's score adds up from 50, one part at a time. */
export function RatingCard(props: { rating?: GameRating | null; you: AnalysisSubject | null; hidden?: boolean }) {
  // One scale for the whole game, so nothing moves when another player is picked.
  const range = createMemo(() => {
    const seen = [START, ...rated(props.rating).flatMap(player => ratingSteps(player.parts).map(step => step.to))]
    return { min: Math.min(...seen) - 1, max: Math.max(...seen) + 1 }
  })
  const x = (value: number) => (100 * (value - range().min)) / (range().max - range().min)
  const ticks = createMemo(() => [...new Set([...niceTicks(range().min, range().max, 6), START])].sort((a, b) => a - b))
  const tone = (points: number) => (props.hidden || !points ? undefined : points > 0 ? 'good' : 'bad')
  return (
    <Show when={ratingOf(props.rating, props.you)}>
      {player => {
        const label = () => (props.hidden ? null : player().label)
        const level = () => (props.hidden ? null : gameLevel(player().score))
        return (
          <section class="pg-card rt-card" aria-label={t('stats_rating')} data-hidden={props.hidden || undefined}>
            <div class="rt-score">
              <strong class="cu-num">
                <Show when={!props.hidden} fallback={<span class="i-ph:lock-simple-fill" aria-hidden="true" />}>
                  <Tooltip content={level()} disabled={!level()}>
                    {trigger => (
                      <span
                        {...trigger}
                        class="rt-ring"
                        role={level() ? 'img' : undefined}
                        aria-label={level() ? `${player().score}, ${level()}` : undefined}
                        tabindex={level() ? '0' : undefined}
                      >
                        <ScoreMark score={player().score} size="card" />
                      </span>
                    )}
                  </Tooltip>
                </Show>
              </strong>
              <Show when={label()}>
                {name => (
                  <span class="rt-badge" data-label={name()}>
                    <span class={LABEL_ICONS[name()]} aria-hidden="true" />
                    {name()}
                  </span>
                )}
              </Show>
            </div>
            <div class="rt-steps">
              <For each={ratingSteps(player().parts)}>
                {step => (
                  <>
                    <span class="rt-part">
                      <span class={step.icon} aria-hidden="true" />
                      {step.label()}
                    </span>
                    <span class="rt-lane">
                      <For each={ticks()}>
                        {tick => <i data-start={tick === START || undefined} style={{ left: `${x(tick)}%` }} />}
                      </For>
                      <Show when={!props.hidden}>
                        <b
                          data-tone={tone(step.points)}
                          style={{
                            left: `${x(Math.min(step.from, step.to))}%`,
                            width: `max(2px, ${x(Math.max(step.from, step.to)) - x(Math.min(step.from, step.to))}%)`,
                          }}
                        />
                      </Show>
                    </span>
                    <span class="rt-points cu-num" data-tone={tone(step.points)}>
                      {props.hidden ? '' : signed(step.points)}
                    </span>
                  </>
                )}
              </For>
              <span class="rt-axis cu-num">
                <For each={ticks()}>
                  {tick => (
                    <span data-start={tick === START || undefined} style={{ left: `${x(tick)}%` }}>
                      {tick}
                    </span>
                  )}
                </For>
              </span>
            </div>
          </section>
        )
      }}
    </Show>
  )
}
