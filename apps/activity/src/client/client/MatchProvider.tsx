import type { MatchController } from './match-controller'
import type { ParentProps } from 'solid-js'
import { useLocation } from '@solidjs/router'
import { createContext, createEffect, onSettled, Show, useContext } from 'solid-js'
import { activityApiGet, activityApiPost } from '../lib/activity-request'
import { isDesktop } from '../platform/desktop-platform'
import { nativeVoice } from '../platform/native-voice'
import { configureClientPlatform } from '../platform/runtime'
import { resolveSessionId } from '../platform/session-resolver'
import { connectToSession, disconnect, resetDraft, setAuthenticatedUser } from '../stores'
import { account } from './account'
import { clearMatchChangeAttempts } from './match-changes'
import { createMatchController } from './match-controller'
import { NotificationRuntime } from './notification-runtime'
import { publicServiceOrigin } from './public-data'
import { SocialRuntime } from './SocialPanel'
import { VoiceProvider } from './VoiceProvider'

const MatchContext = createContext<MatchController>()
export const useMatches = () => useContext(MatchContext)
const hintKey = (id: string) => `civup:last-match:${id}`

export function MatchProvider(props: ParentProps) {
  const location = useLocation()
  const matches = createMatchController({
    get: activityApiGet,
    post: activityApiPost,
    resolveSessionId,
    connect: (value, change) => {
      const origin = new URL(publicServiceOrigin() || window.location.origin)
      resetDraft()
      connectToSession(
        { host: origin.host, prefix: 'api/parties' },
        value.session.sessionId,
        value.sessionAccessToken,
        { onStateChanged: change, keepAfterDraft: true },
      )
    },
    disconnect,
    readHint: id => {
      try {
        return localStorage.getItem(hintKey(id))
      } catch {
        return null
      }
    },
    writeHint: (id, value) => {
      try {
        if (value) localStorage.setItem(hintKey(id), value)
        else localStorage.removeItem(hintKey(id))
      } catch {
        /* Storage is optional; never keep live state in it. */
      }
    },
  })
  let previousAccount: string | null = null
  createEffect(
    () => account()?.accountId ?? null,
    id => {
      if (previousAccount !== id) clearMatchChangeAttempts()
      previousAccount = id
    },
  )
  // The legacy channel shell owns its own subscription. Never run two owners.
  const legacy = () => !isDesktop() && location.pathname.startsWith('/web/')
  createEffect(
    () => ({ user: legacy() ? null : account(), legacy: legacy() }),
    ({ user, legacy }) => {
      if (legacy) {
        matches.suspend()
        return
      }
      if (!user) {
        matches.signOut()
        return
      }
      if (!isDesktop()) configureClientPlatform('web', 'cookie')
      setAuthenticatedUser({ userId: user.playerId, displayName: user.displayName, avatarUrl: user.avatarUrl })
      void matches.restore(user.playerId, user.accountId)
    },
  )
  onSettled(() => {
    const visible = () => {
      if (document.visibilityState !== 'hidden' && account()) void matches.refresh()
    }
    document.addEventListener('visibilitychange', visible)
    return () => document.removeEventListener('visibilitychange', visible)
  })
  onSettled(() => () => matches.dispose())
  const socialSession = () => {
    const value = matches.selected()
    return value &&
      matches.isMember(value.session.sessionId) &&
      value.session.phase !== 'reported' &&
      value.session.phase !== 'cancelled'
      ? value.session
      : null
  }
  return (
    <MatchContext value={matches}>
      <VoiceProvider matches={matches} native={isDesktop() ? nativeVoice : null}>
        <Show when={!legacy()}>
          <SocialRuntime
            playerId={account()?.playerId ?? null}
            sessionId={socialSession()?.sessionId ?? null}
            sessionPhase={socialSession()?.phase ?? null}
          />
          <NotificationRuntime />
        </Show>
        {props.children}
      </VoiceProvider>
    </MatchContext>
  )
}
