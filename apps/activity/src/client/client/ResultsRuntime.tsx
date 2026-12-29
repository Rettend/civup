import type { ResultsPhase } from './results'
import type { SessionStateSnapshot } from '@civup/session'
import { useLocation, useNavigate } from '@solidjs/router'
import { createEffect, untrack } from 'solid-js'
import { account } from './account'
import { useMatches } from './MatchProvider'
import {
  markShown,
  rankBefore,
  rememberRankBefore,
  resultsPath,
  resultsPhase,
  resultsToOpen,
  shownList,
} from './results'
import { readScoutingCached, scoutingKey, scoutingLadder } from './scouting'

/** Opens the results screen when the viewer's match is reported, and remembers their rank before it. */
export function ResultsRuntime() {
  const matches = useMatches()
  const location = useLocation()
  const navigate = useNavigate()
  let previous: { sessionId: string; phase: ResultsPhase } | null = null
  createEffect(
    () => ({ selected: matches?.selected() ?? null, user: account() }),
    ({ selected, user }) => {
      const previousPhase = previous && previous.sessionId === selected?.session.sessionId ? previous.phase : null
      previous = selected ? { sessionId: selected.session.sessionId, phase: resultsPhase(selected) } : null
      if (!selected || !user) return
      captureRankBefore(selected, user)
      const next = resultsToOpen({
        selected,
        playerId: user.playerId,
        previousPhase,
        pathname: untrack(() => location.pathname),
        now: Date.now(),
        shown: shownList(user.accountId),
      })
      if (!next) return
      markShown(user.accountId, next.key)
      if (next.open) navigate(resultsPath(next.matchId))
    },
  )
  return null
}

/**
 * While the match is still being played, remember the viewer's rank on its ladder for the rank-up after the
 * result. Reuse the scouting read when available; matches without scouting only read the viewer's rank.
 */
function captureRankBefore(selected: SessionStateSnapshot, user: { accountId: string; playerId: string }) {
  const session = selected.session
  const matchId = session.matchId
  if (!matchId || resultsPhase(selected) === 'reported' || session.phase === 'cancelled' || selected.terminalPending)
    return
  if (!selected.roster.some(player => player.playerId === user.playerId)) return
  if (rankBefore(user.accountId, matchId)) return
  const ladder = scoutingLadder(session.mode, { redDeath: session.gameSettings?.ruleset === 'red-death' })
  const playerIds = session.scoutingEnabled === false ? [user.playerId] : selected.roster.map(player => player.playerId)
  const key = scoutingKey(playerIds, ladder)
  if (!key || !ladder) return
  void readScoutingCached(key).then(result => {
    if (result.status !== 'ready' || account()?.accountId !== user.accountId) return
    const card = result.data.items.find(item => item.player.playerId === user.playerId)
    if (!card && !result.data.checked.includes(user.playerId)) return
    rememberRankBefore(user.accountId, matchId, {
      ladder,
      tier: card?.rank?.tier ?? null,
      label: card?.rank?.label ?? null,
    })
  })
}
