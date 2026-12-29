import type { DraftState, DraftStep } from '@civup/game'
import { draftFormatMap } from '@civup/game'

export function allowsDuplicateDraftPicks(state: DraftState | null | undefined): boolean {
  return state?.duplicateFactions === true
}

export function visibleDraftBans(state: DraftState) {
  const step = state.steps[state.currentStepIndex]
  if (state.status !== 'active' || step?.action !== 'ban' || draftFormatMap.get(state.formatId)?.blindBans !== false)
    return [...state.bans, ...state.pendingBlindBans]
  const submitted = Object.entries(state.submissions).flatMap(([seat, ids]) =>
    ids.map(civId => ({ seatIndex: Number(seat), civId, stepIndex: state.currentStepIndex })),
  )
  return [...state.bans, ...submitted]
}

export function unavailableDraftCivIds(state: DraftState | null | undefined): Set<string> {
  if (!state) return new Set()
  const civIds = [...state.bans, ...(state.blindPickBans ?? [])].map(ban => ban.civId)
  civIds.push(...currentSubmissionCivIds(state))
  if (!allowsDuplicateDraftPicks(state)) civIds.push(...state.picks.map(pick => pick.civId))
  return new Set(civIds)
}

/** The unconfirmed choices of this step that other cards must already treat as taken. */
function currentSubmissionCivIds(state: DraftState): string[] {
  const step = state.status === 'active' ? state.steps[state.currentStepIndex] : null
  if (!step) return []
  if (step.action === 'ban' && isBlindBanStep(state, step)) return state.pendingBlindBans.map(ban => ban.civId)
  const visible = step.action === 'ban' || (!step.reveal && !allowsDuplicateDraftPicks(state))
  return visible ? Object.values(state.submissions).flat() : []
}

function isBlindBanStep(state: DraftState, step: DraftStep): boolean {
  const format = draftFormatMap.get(state.formatId)
  if (format?.blindBans !== true) return false
  if (step.seats === 'all') return true
  return step.seats.length > 1
}
