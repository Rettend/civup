import { useLocation } from '@solidjs/router'
import { createEffect, createMemo, onSettled, Show } from 'solid-js'
import { startAutomaticRecording } from '../platform/automatic-recording'
import {
  companionState,
  connectCompanion,
  lobbyChanged,
  refreshCompanion,
  setCompanionVisibleSession,
} from '../platform/companion'
import { isDesktop } from '../platform/desktop-platform'
import { localCheck, updateBgeAutomatically } from '../platform/mod-check'
import { subscribeSelectedNotifications } from '../stores/connection-store'
import { account } from './account'
import { useMatches } from './MatchProvider'
import { notifyBgeUpdate, setNotificationGameFocus } from './notification-runtime'
import { sharePaceMatchWithOverlay } from './pace/pace-match'
import { ResultPrompt } from './ResultPrompt'

/** App-owned native subscription. Routes and settings only consume its state. */
export function CompanionRuntime() {
  const location = useLocation(),
    matches = useMatches()
  sharePaceMatchWithOverlay(matches)
  createEffect(
    createMemo(() => {
      const current = account()
      const state = companionState()
      if (!current || !state?.preferences?.gameFolder || state.preferences.bgeAuto === false || state.game.gameRunning)
        return null
      const selected = matches.selected()?.session
      const check = localCheck()
      const available = check?.installation?.update === 'available' ? check.release?.id : null
      return JSON.stringify([
        current.accountId,
        state.preferences.gameFolder,
        selected?.sessionId,
        selected?.phase,
        available,
      ])
    }),
    key => {
      if (!key) return
      const check = () =>
        void updateBgeAutomatically().then(version => {
          if (version) notifyBgeUpdate(version)
        })
      check()
      const timer = setInterval(check, 30 * 60_000)
      return () => clearInterval(timer)
    },
  )
  createEffect(
    createMemo(() => companionState()?.game.gameForeground ?? null),
    value => setNotificationGameFocus(value),
  )
  createEffect(
    createMemo(() => {
      const user = account(),
        selected = matches.selected()?.session
      const encoded = /^\/match\/([^/]+)(?:\/[^/]+)?$/.exec(location.pathname)?.[1]
      let id: string | undefined
      try {
        id = encoded ? decodeURIComponent(encoded) : undefined
      } catch {
        /* No visible match. */
      }
      return JSON.stringify([
        location.pathname,
        user?.accountId ?? null,
        user?.playerId ?? null,
        user && selected && (id === selected.sessionId || id === selected.matchId) ? selected.sessionId : null,
      ])
    }),
    key => {
      const [, owner, , session] = JSON.parse(key) as [string, string | null, string | null, string | null]
      setCompanionVisibleSession(session, owner)
    },
  )
  createEffect(
    createMemo(() => {
      const selected = account() ? matches.selected()?.session : null
      return selected ? JSON.stringify([selected.sessionId, selected.phase]) : null
    }),
    key => {
      if (!key) return
      const [session] = JSON.parse(key) as [string]
      lobbyChanged()
      return subscribeSelectedNotifications(session, message => {
        if (message.type === 'civ-lobby') lobbyChanged()
      })
    },
  )
  onSettled(() => {
    if (!isDesktop()) return
    let disposed = false,
      disconnect: (() => void) | undefined
    const stopRecording = startAutomaticRecording(
      () => (companionState()?.preferences?.record ? (account()?.accountId ?? null) : null),
      () => void refreshCompanion(),
    )
    void connectCompanion().then(cleanup => {
      if (disposed) cleanup()
      else disconnect = cleanup
    })
    return () => {
      disposed = true
      stopRecording()
      setCompanionVisibleSession(null, null)
      disconnect?.()
      setNotificationGameFocus(null)
    }
  })
  return (
    <Show
      when={
        account() &&
        account()?.accountId === companionState()?.resultPrompt?.accountId &&
        companionState()?.resultPrompt?.sessionId
      }
    >
      {session => <ResultPrompt session={session()} path={location.pathname} />}
    </Show>
  )
}
