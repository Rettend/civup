import type { SessionServerMessage } from '@civup/session'
import { createEffect, createSignal, latest, onSettled, Show, untrack } from 'solid-js'
import { createLocalDelivery } from '../platform/notification-adapter'
import { subscribeSelectedNotifications } from '../stores/connection-store'
import { t } from './i18n'
import { createNotificationDispatcher } from './notification-dispatcher'
import { social } from './social-state'
import { notificationLabels } from './SocialPanel'

const [updatedBge, setUpdatedBge] = createSignal<string | null>(null)
let dismissBge: ReturnType<typeof setTimeout> | undefined
export function notifyBgeUpdate(version: string) {
  setUpdatedBge(version)
  clearTimeout(dismissBge)
  dismissBge = setTimeout(() => setUpdatedBge(null), 5000)
}

export const localDelivery = createLocalDelivery(alert => t(alert.label ?? notificationLabels[alert.event]))
export const notifications = createNotificationDispatcher({
  reset: localDelivery.adapter.reset,
  deliver(channel, alert, current) {
    return localDelivery.adapter.deliver(
      channel,
      alert,
      () => current() && (!alert.sessionId || alert.sessionId === latest(social.sessionId)),
    )
  },
})

/** Only the app-owned companion's verified selected-process foreground signal supplies this value. */
let gameFocused: boolean | null = null
let updateFocus: (() => void) | null = null
export function setNotificationGameFocus(value: boolean | null) {
  gameFocused = value
  updateFocus?.()
}

/** Called only with messages from the already-owned canonical selected-session socket. */
export function selectedDraftAlert(sessionId: string, message: SessionServerMessage, now = Date.now()) {
  if (message.type !== 'update' || message.state.status !== 'active') return null
  if (!message.events.some(event => event.type === 'DRAFT_STARTED')) return null
  return {
    keys: [`draft-start:${sessionId}`],
    event: 'ready_check' as const,
    label: 'social_drafting' as const,
    sessionId,
    createdAt: now,
  }
}

/** Mount once BESIDE the canonical SocialRuntime, above routes, on browser/desktop/Activity. */
export function NotificationRuntime() {
  let unsubscribeSession: (() => void) | undefined
  let socialGeneration = -1
  const update = () =>
    untrack(() =>
      notifications.updateContext({
        foreground: document.visibilityState !== 'hidden' && document.hasFocus(),
        playing: latest(social.sessionPhase) === 'active',
        gameFocused,
        sessionId: latest(social.sessionId),
      }),
    )
  createEffect(
    () => ({ id: social.identity(), generation: social.identityGeneration(), session: social.sessionId() }),
    ({ id, session }) => {
      unsubscribeSession?.()
      const identityChanged = notifications.capture()?.id !== id
      notifications.identify(id)
      socialGeneration = social.captureIdentity()
      const sourceGeneration = socialGeneration
      const token = notifications.capture()
      if (id && identityChanged) {
        void social.loadPreferences()
        void localDelivery.inspect()
      }
      if (id && session) {
        unsubscribeSession = subscribeSelectedNotifications(session, message => {
          if (!social.isCurrent(sourceGeneration) || latest(social.sessionId) !== session) return
          const alert = selectedDraftAlert(session, message)
          if (alert) notifications.accept(alert, token)
        })
      }
      update()
    },
  )
  createEffect(social.preferences, preferences => notifications.configure(preferences))
  createEffect(social.sessionPhase, update)
  onSettled(() => {
    const unsubscribeIdentity = social.observeIdentityReset(() => notifications.dispose())
    const unsubscribeInbox = social.observeInbox((items, id, generation) => {
      const token = notifications.capture()
      if (token?.id === id && generation === socialGeneration) notifications.inbox(items, token)
    })
    updateFocus = update
    document.addEventListener('visibilitychange', update)
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    update()
    return () => {
      unsubscribeSession?.()
      unsubscribeInbox()
      unsubscribeIdentity()
      updateFocus = null
      gameFocused = null
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('focus', update)
      window.removeEventListener('blur', update)
      notifications.dispose()
    }
  })
  return (
    <Show when={updatedBge()}>
      {version => (
        <div class="client-notice bottom-5 right-5 fixed z-[90]" role="status">
          {t('component_updated', { version: version() })}
        </div>
      )}
    </Show>
  )
}
