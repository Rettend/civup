import { useParams } from '@solidjs/router'
import { Show } from 'solid-js'
import { useActivityController } from '../activity/activity-context'
import { lazyScreen } from '../lib/lazy-screen'
import { isEmbedded } from '../platform/desktop-platform'
import { MatchPageView } from './MatchPage'
import { useMatches } from './MatchProvider'
import { PublicMatchActions } from './PublicMatchActions'

const LiveMatchPage = lazyScreen(() => import('./LiveMatchPage'))
const EmbeddedLiveMatchRoute = lazyScreen(() => import('../activity/routes/EmbeddedLiveMatchRoute'))

export default function MatchRoute() {
  return <>{isEmbedded() ? <EmbeddedMatchRoute /> : <SharedMatchRoute />}</>
}

function EmbeddedMatchRoute() {
  const params = useParams()
  const activity = useActivityController()
  const completedVersion = () => {
    const snapshot = activity?.selectedSession?.()
    if (snapshot?.terminalPending) return 0
    const selected = snapshot?.session
    return selected?.phase === 'reported' &&
      (selected.sessionId === params.sessionId || selected.matchId === params.sessionId)
      ? selected.version
      : 0
  }
  return (
    <Show when={`match:${completedVersion()}`} keyed>
      {_version => (
        <MatchPageView
          liveFallback={params.tab === 'analysis' ? undefined : () => <EmbeddedLiveMatchRoute />}
          resultActions={(matchId, context) => (
            <PublicMatchActions
              matchId={matchId}
              players={context.players}
              onApplied={context.refresh}
              header={context.header}
            />
          )}
        />
      )}
    </Show>
  )
}

function SharedMatchRoute() {
  const params = useParams()
  const matches = useMatches()
  const completedVersion = () => {
    const snapshot = matches.selected()
    if (snapshot?.terminalPending) return 0
    const selected = snapshot?.session
    return selected?.phase === 'reported' &&
      (selected.sessionId === params.sessionId || selected.matchId === params.sessionId)
      ? selected.version
      : 0
  }
  return (
    <Show when={`match:${completedVersion()}`} keyed>
      {_version => (
        <MatchPageView
          liveFallback={params.tab === 'analysis' ? undefined : () => <LiveMatchPage />}
          resultActions={(matchId, context) => (
            <PublicMatchActions
              matchId={matchId}
              players={context.players}
              onApplied={context.refresh}
              header={context.header}
            />
          )}
        />
      )}
    </Show>
  )
}
