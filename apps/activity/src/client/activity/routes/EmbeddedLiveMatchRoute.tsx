import { useParams } from '@solidjs/router'
import { createEffect, createSignal, onSettled, Show, untrack } from 'solid-js'
import { t } from '../../client/i18n'
import { BrowseLobbiesLink, StatusScreen } from '../../components/StatusScreen'
import { Button } from '../../components/ui/Button'
import { ActivityLoadingPage, useActivityController } from '../activity-context'
import WebSessionRoute from './WebSessionRoute'

/** Resolve a live shared link through the existing embedded Activity owner. */
export default function EmbeddedLiveMatchRoute() {
  const params = useParams<{ sessionId: string }>()
  const activity = useActivityController()
  const [failed, setFailed] = createSignal(false)
  let attempted: string | null = null
  let disposed = false
  onSettled(() => () => {
    disposed = true
  })
  const matchesTarget = () => {
    const state = activity.state()
    return state.status === 'lobby-waiting'
      ? state.lobby.id === params.sessionId
      : state.status === 'authenticated' && (state.lobbyId === params.sessionId || state.matchId === params.sessionId)
  }
  const select = async () => {
    const id = params.sessionId
    const actor = activity.playerId?.()
    const option = activity.availableTargets().find(value => value.lobbyId === id || value.matchId === id)
    if (!option || !actor || activity.pickerBusy()) return
    attempted = id
    setFailed(false)
    try {
      await activity.handleTargetSelection(
        option,
        () => !disposed && id === params.sessionId && actor === activity.playerId?.(),
      )
    } catch (error) {
      console.error('Embedded match selection failed', error)
    }
    if (!disposed && id === params.sessionId && !matchesTarget()) setFailed(true)
  }
  createEffect(
    () => ({
      id: params.sessionId,
      state: activity.state(),
      matches: matchesTarget(),
      options: activity.availableTargets(),
      actor: activity.playerId?.(),
    }),
    ({ id, state, matches }) => {
      if (state.status !== 'loading' && !matches && attempted !== id) void untrack(select)
    },
  )
  return (
    <Show
      when={matchesTarget()}
      fallback={
        <Show when={activity.state().status !== 'loading' && !activity.pickerBusy()} fallback={<ActivityLoadingPage />}>
          <StatusScreen
            icon="i-ph-warning-circle-bold"
            tone="danger"
            title={t('match_load_failed')}
            actions={
              <>
                <Show when={failed()}>
                  <Button variant="primary" onClick={() => void select()}>
                    <span class="i-ph-arrow-clockwise" aria-hidden="true" />
                    {t('retry')}
                  </Button>
                </Show>
                <BrowseLobbiesLink variant={failed() ? 'secondary' : 'primary'} />
              </>
            }
          />
        </Show>
      }
    >
      <WebSessionRoute />
    </Show>
  )
}
