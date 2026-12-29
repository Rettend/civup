import type { StatsData } from '../components/stats/context'
import type { Scouting } from './scouting'
import type { PublicLeaderboardMode } from '@civup/session/public-statistics'
import type { ParentProps } from 'solid-js'
import { createMemo } from 'solid-js'
import { isCivBlitzFormatId, isRedDeathFormatId } from '@civup/game'
import { StatsDataContext, useStatsData } from '../components/stats/context'
import { draftStore } from '../stores/draft-store'
import { createScouting, ScoutingContext, scoutingLadder, scoutingSummary, useScouting } from './scouting'

/**
 * Loads the scouting cards for a lobby, draft or match and shares them below, including with hover cards, which
 * then need no profile read for these players. Inside another provider (the outer match page, or the gallery's
 * `value`) it steps aside, so one roster is read once.
 */
export function ScoutingProvider(
  props: ParentProps<{ ids?: readonly string[]; ladder?: PublicLeaderboardMode | null; value?: Scouting }>,
) {
  if (useScouting()) return <>{props.children}</>
  const scouting = props.value ?? createScouting(() => ({ ids: props.ids ?? [], ladder: props.ladder ?? null }))
  const inherited = useStatsData()
  const known = (playerId: string) => {
    const card = scouting.card(playerId)
    const ladder = scouting.ladder()
    return card && ladder ? scoutingSummary(card, ladder) : null
  }
  const data: StatsData = {
    ...inherited,
    summary: playerId => known(playerId) ?? inherited.summary?.(playerId) ?? null,
    // Players without games on this ladder still get their profile's other modes.
    requestSummary: inherited.requestSummary && (playerId => known(playerId) || inherited.requestSummary!(playerId)),
  }
  return (
    <ScoutingContext value={scouting}>
      <StatsDataContext value={data}>{props.children}</StatsDataContext>
    </ScoutingContext>
  )
}

/** The players seated in the current draft and its ladder. */
export function draftScoutingRoster(mode: string | null | undefined) {
  const state = draftStore.state
  return {
    ids: state?.seats.map(seat => seat.playerId) ?? [],
    ladder: scoutingLadder(mode, {
      redDeath: isRedDeathFormatId(state?.formatId),
      civBlitz: isCivBlitzFormatId(state?.formatId),
    }),
  }
}

/** Scouting for an Activity draft, where the draft store holds the roster. */
export function DraftScoutingProvider(props: ParentProps<{ mode: string | null | undefined; enabled: boolean }>) {
  const roster = createMemo(() => draftScoutingRoster(props.mode))
  return (
    <ScoutingProvider ids={roster().ids} ladder={props.enabled ? roster().ladder : null}>
      {props.children}
    </ScoutingProvider>
  )
}
