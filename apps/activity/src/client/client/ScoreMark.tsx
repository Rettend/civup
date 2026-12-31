import type { RankTier } from '../components/stats/rank-map'
import { RANK_EMBLEMS } from '../components/stats/rank-map'
import './score-mark.css'

/** The lowest score of each rank colour, set so that each is about as common as that rank. */
const STEPS: readonly [from: number, tier: RankTier][] = [
  [68, 'tier1'],
  [60, 'tier2'],
  [52, 'tier3'],
  [35, 'tier4'],
  [0, 'tier5'],
]

export const scoreTier = (score: number) => STEPS.find(([from]) => score >= from)?.[1] ?? 'tier5'
export const scoreColor = (score: number) => RANK_EMBLEMS[scoreTier(score)].color

/** A score from 0 to 100 in a ring that fills with it. */
export function ScoreMark(props: { score: number; size: 'chip' | 'row' | 'card' }) {
  return (
    <span
      class="sc-mark cu-num"
      data-size={props.size}
      style={{ '--sc-color': scoreColor(props.score), '--sc-score': props.score }}
    >
      {props.score}
    </span>
  )
}
