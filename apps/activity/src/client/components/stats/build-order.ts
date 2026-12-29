// Build order from analysis events. The public archive keeps only some event details; events whose type it
// drops (governors, governments, ages) still mark their turn, and gain names once the details are public.
import type { GameType } from './game-types'
import type { PublicBuildSummary } from './profile-data'
import type { PublicGameAnalysis } from '@civup/session/game-archive'
import { districtType, governmentType, governorType, wonderType } from './game-types'

type AnalysisEvent = PublicGameAnalysis['events'][number]

/** Match rows carry at most this many districts. */
export const MAX_DISTRICTS = 12

export type BuildStepKind =
  | 'city'
  | 'capture'
  | 'district'
  | 'wonder'
  | 'governor'
  | 'promotion'
  | 'government'
  | 'golden-age'
  | 'dark-age'
  | 'pantheon'

export interface BuildStep {
  kind: BuildStepKind
  turn: number
  /** Resolved game type, when the event names one. */
  item: GameType | null
}

const numberDetail = (event: AnalysisEvent, key: string) =>
  typeof event.details[key] === 'number' ? (event.details[key] as number) : null

/** Every build step for one player, by turn. Repeated observations of the same district or governor count once. */
export function buildSteps(events: readonly AnalysisEvent[], playerId: string): BuildStep[] {
  const steps: BuildStep[] = []
  const seen = new Set<string>()
  const once = (key: string) => (seen.has(key) ? false : (seen.add(key), true))
  for (const event of [...events].filter(value => value.playerId === playerId).sort((a, b) => a.turn - b.turn)) {
    switch (event.type) {
      case 'districtBuilt': {
        const item = districtType(numberDetail(event, 'districtType'))
        if (item && once(`district:${item.type}:${numberDetail(event, 'cityId') ?? event.turn}`))
          steps.push({ kind: 'district', turn: event.turn, item })
        break
      }
      case 'cityBuiltItemCompleted': {
        const item = wonderType(numberDetail(event, 'itemHash'))
        if (item && once(`wonder:${item.type}`)) steps.push({ kind: 'wonder', turn: event.turn, item })
        break
      }
      case 'cityFirstObserved':
        steps.push({ kind: 'city', turn: event.turn, item: null })
        break
      case 'cityOwnerChanged':
        steps.push({ kind: 'capture', turn: event.turn, item: null })
        break
      case 'governorAssigned': {
        const hash = numberDetail(event, 'governorType')
        // Without the governor's type, a reassignment can't be told from a new appointment.
        if (hash != null && once(`governor:${hash}`))
          steps.push({ kind: 'governor', turn: event.turn, item: governorType(hash) })
        break
      }
      case 'governorPromoted':
        steps.push({ kind: 'promotion', turn: event.turn, item: governorType(numberDetail(event, 'governorType')) })
        break
      case 'governmentChanged':
        steps.push({
          kind: 'government',
          turn: event.turn,
          item: governmentType(numberDetail(event, 'currentGovernment')),
        })
        break
      case 'ageChanged':
        if (event.details.currentHasGoldenAge === true && event.details.previousHasGoldenAge !== true)
          steps.push({ kind: 'golden-age', turn: event.turn, item: null })
        else if (event.details.currentHasDarkAge === true && event.details.previousHasDarkAge !== true)
          steps.push({ kind: 'dark-age', turn: event.turn, item: null })
        break
      case 'pantheonChanged':
        if (once('pantheon')) steps.push({ kind: 'pantheon', turn: event.turn, item: null })
        break
    }
  }
  return steps
}

/** The BuildStrip summary, as match rows will carry it: districts in build order, most cities and governors. */
export function buildSummary(
  report: Pick<PublicGameAnalysis, 'events' | 'players'>,
  playerId: string,
): PublicBuildSummary | null {
  const player = report.players.find(value => value.playerId === playerId)
  if (!player) return null
  const steps = buildSteps(report.events, playerId)
  const cities = player.turns
    .map(turn => turn.values.cities)
    .filter((value): value is number => value != null && Number.isFinite(value))
  return {
    districts: steps.flatMap(step => (step.kind === 'district' ? [step.item!.type] : [])).slice(0, MAX_DISTRICTS),
    maxCities: cities.length ? Math.max(...cities) : null,
    governors: steps.flatMap(step => (step.kind === 'governor' && step.item ? [step.item.type] : [])),
  }
}
