import type { MatchActionPlayer } from './MatchActions'
import type { MatchHeaderParts } from './MatchPage'
import type { JSX } from '@solidjs/web'
import { Show } from 'solid-js'
import { useActivityController } from '../activity/activity-context'
import { Menu } from '../components/ui/Menu'
import { isEmbedded } from '../platform/desktop-platform'
import { account } from './account'
import { t } from './i18n'
import { MatchActions } from './MatchActions'
import { useMatches } from './MatchProvider'
import { MatchSignIn } from './MatchSignIn'

/** Public results remain anonymous until identity is already known or controls are requested. */
export function PublicMatchActions(props: {
  matchId: string
  players: readonly { playerId: string; displayName: string | null }[]
  onApplied: () => void
  header: (parts: MatchHeaderParts) => JSX.Element
}) {
  const activity = isEmbedded() ? useActivityController() : null
  const matches = isEmbedded() ? null : useMatches()
  const identity = () => (isEmbedded() ? (activity?.playerId?.() ?? null) : (account()?.playerId ?? null))
  const refreshKey = () => {
    const snapshot = isEmbedded() ? activity?.selectedSession?.() : matches?.selected()
    return snapshot?.session.matchId === props.matchId ? snapshot.session.version : 0
  }
  const players = (): MatchActionPlayer[] =>
    props.players.map(player => ({
      playerId: player.playerId,
      displayName: player.displayName ?? player.playerId,
    }))
  return (
    <Show
      when={identity()}
      fallback={props.header({
        menu: isEmbedded() ? undefined : <Menu label={t('match_actions')} content={() => <MatchSignIn />} />,
      })}
    >
      <MatchActions
        header={props.header}
        matchId={props.matchId}
        identityPlayerId={identity()}
        players={players()}
        refreshKey={refreshKey()}
        onApplied={props.onApplied}
      />
    </Show>
  )
}
