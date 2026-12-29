import type { RankBand } from '../../client/pace/types'
import type { LeaderGuideLeader } from './LeaderGuidePanel'
import { createMemo, Show } from 'solid-js'
import { benchmarkMode } from '../../client/pace/benchmarks'
import { useOwnRankBand } from '../../client/pace/rank-band'
import { currentMode, draftStore, isCivBlitzDraft, isHiddenDraftMode, isRedDeathDraft, userId } from '../../stores'
import { LeaderGuideButton } from './LeaderGuideButton'

/** The picked leaders in the current draft that have guides: yours, then teammates, then opponents. */
export function matchGuideLeaders(rankBand: RankBand | null): LeaderGuideLeader[] {
  const state = draftStore.state
  if (!state || isCivBlitzDraft() || isRedDeathDraft()) return []
  const me = state.seats.find(seat => seat.playerId === userId())
  const hidden = isHiddenDraftMode()
  const leaders = state.picks.flatMap((pick): LeaderGuideLeader[] => {
    const seat = state.seats[pick.seatIndex]
    if (!seat || !pick.civId) return []
    if (seat.playerId === userId()) return [{ leaderId: pick.civId, relation: 'you', rankBand }]
    if (hidden) return []
    if (!me) return [{ leaderId: pick.civId }]
    return [{ leaderId: pick.civId, relation: me.team != null && seat.team === me.team ? 'teammate' : 'opponent' }]
  })
  const order = { you: 0, teammate: 1, opponent: 2 }
  return leaders.sort((a, b) => order[a.relation ?? 'opponent'] - order[b.relation ?? 'opponent'])
}

/** The guide button for a match, opening on your own leader. */
export function MatchLeaderGuide(props: { rankBand?: RankBand | null; compact?: boolean }) {
  const ownBand = useOwnRankBand(userId)
  const leaders = createMemo(() => matchGuideLeaders(props.rankBand ?? ownBand()))
  return (
    <Show when={leaders().length}>
      <LeaderGuideButton leaders={leaders()} mode={benchmarkMode(currentMode())} compact={props.compact} />
    </Show>
  )
}
