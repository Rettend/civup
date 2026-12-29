import type { ChatMessage, ChatModeration, ChatServerMessage, QuickMessageKey } from '@civup/session'
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { Button } from '../components/ui/Button'
import { IconButton } from '../components/ui/IconButton'
import { TextInput } from '../components/ui/TextInput'
import { activityApiGet } from '../lib/activity-request'
import { connectionStatus, sendSelectedChat, subscribeSelectedChat } from '../stores/connection-store'
import { createChatState } from './chat-state'
import { t } from './i18n'
import { locale } from './preferences'
import { social } from './social-state'
import './social.css'

export interface MatchChatProps {
  sessionId: string
  playerId: string
  /** Current authenticated account role, not a Discord guild role. */
  isModerator?: boolean
  hostId: string
  /** Current canonical roster; unknown means no participant moderation controls. */
  participantIds?: readonly string[]
  readOnly?: boolean
}
const quickLabels: Record<QuickMessageKey, Parameters<typeof t>[0]> = {
  updating_mods: 'chat_updating_mods',
  two_minutes: 'chat_two_minutes',
  hosting_now: 'chat_hosting_now',
  cannot_hear: 'chat_cannot_hear',
}

export function measureChatText(text: string, limit: number) {
  const trimmed = text.trim()
  const bytes = new TextEncoder().encode(trimmed).length
  const characters = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(trimmed)].length
  return { characters, nearLimit: bytes >= limit * 0.8, tooLong: bytes > limit }
}
export function canModerateChat(
  actor: Pick<MatchChatProps, 'playerId' | 'isModerator' | 'hostId' | 'participantIds'>,
  targetId: string,
) {
  if (actor.playerId === targetId) return false
  if (actor.isModerator || actor.playerId === actor.hostId) return true
  return (
    !!actor.participantIds?.includes(actor.playerId) &&
    targetId !== actor.hostId &&
    !actor.participantIds.includes(targetId)
  )
}

/** Session/identity changes dispose old subscriptions and unconfirmed actions. */
export function MatchChat(props: MatchChatProps) {
  const key = createMemo(() => `${props.sessionId}:${props.playerId}`)
  return (
    <Show when={key()} keyed>
      {_key => <SessionChat {...props} />}
    </Show>
  )
}

function SessionChat(props: MatchChatProps) {
  const sessionId = untrack(() => props.sessionId)
  const chat = createChatState(
    sessionId,
    {
      history: (before, signal) =>
        activityApiGet<Extract<ChatServerMessage, { type: 'chat-history' }>>(
          `/api/social/sessions/${encodeURIComponent(sessionId)}/chat?limit=40${before ? `&before=${before}` : ''}`,
          { signal, cache: 'no-store' },
        ),
      send: message => sendSelectedChat(sessionId, message),
      subscribe: accept => subscribeSelectedChat(sessionId, accept),
    },
    untrack(() => props.playerId),
  )
  const [text, setText] = createSignal('')
  const [target, setTarget] = createSignal<ChatMessage | null>(null)
  const [reason, setReason] = createSignal('')
  const [controlFailed, setControlFailed] = createSignal(false)
  const messageSize = createMemo(() => measureChatText(text(), 512))
  const reasonSize = createMemo(() => measureChatText(reason(), 200))
  const connected = () => connectionStatus() === 'connected'
  createEffect(chat.acknowledgedText, value => {
    if (value && value === text().trim()) setText('')
  })
  const hidden = (id: string) =>
    social.controls().some(control => control.playerId === id && (control.muted || control.blocked))
  createEffect(connectionStatus, (status, previous) => {
    if (status === 'connected' || previous === undefined) void chat.refresh()
    if (status !== 'connected') chat.disconnected()
  })
  onSettled(() => {
    void social.loadControls()
    const focus = () => void chat.refresh()
    window.addEventListener('focus', focus)
    return () => {
      window.removeEventListener('focus', focus)
      chat.dispose()
    }
  })
  const send = (event: SubmitEvent) => {
    event.preventDefault()
    if (messageSize().tooLong || !text().trim() || !connected() || !chat.ready() || chat.pending()) return
    chat.send({ text: text().trim() })
  }
  const moderate = (action: ChatModeration['action']) => {
    const message = target()
    if (!message || !reason().trim() || reasonSize().tooLong || !canModerateChat(props, message.player.playerId)) return
    if (chat.moderate({ action, targetId: message.player.playerId, messageId: message.id, reason: reason().trim() })) {
      setTarget(null)
      setReason('')
    }
  }
  const stamp = (value: number) =>
    new Intl.DateTimeFormat(locale(), { hour: '2-digit', minute: '2-digit' }).format(value)
  return (
    <section class="social-chat" aria-label={t('chat_match')}>
      <div class="client-section-heading">
        <h2>{t('chat_match')}</h2>
        <IconButton label={t('refresh')} onClick={() => void chat.refresh()} disabled={chat.loading()}>
          <span class="i-ph-arrow-clockwise-bold" aria-hidden="true" />
        </IconButton>
      </div>
      <Show when={chat.nextBefore()}>
        <Button variant="quiet" disabled={chat.loading()} onClick={() => void chat.refresh(chat.nextBefore()!)}>
          {t('chat_older')}
        </Button>
      </Show>
      <Show when={chat.loading()}>
        <p role="status">{t('loading')}</p>
      </Show>
      <ul class="social-chat-log" aria-label={t('chat_messages')}>
        <For each={chat.messages().filter(message => !hidden(message.player.playerId))}>
          {message => (
            <li class="social-chat-message">
              <Show when={message.player.avatarUrl}>
                <img class="social-chat-avatar" src={message.player.avatarUrl!} alt="" referrerpolicy="no-referrer" />
              </Show>
              <div>
                <div class="social-chat-meta">
                  <strong>{message.player.displayName}</strong>
                  <time datetime={new Date(message.createdAt).toISOString()}>{stamp(message.createdAt)}</time>
                </div>
                <p class="social-chat-text">
                  {message.deleted
                    ? t('chat_deleted')
                    : message.quickKey
                      ? t(quickLabels[message.quickKey])
                      : message.text}
                </p>
                <Show when={message.player.playerId !== props.playerId}>
                  <div class="social-actions">
                    <Button
                      variant="quiet"
                      onClick={() =>
                        void social.control(message.player.playerId, { muted: true }).then(ok => setControlFailed(!ok))
                      }
                    >
                      {t('social_mute_me')}
                    </Button>
                    <Show when={canModerateChat(props, message.player.playerId)}>
                      <Button
                        variant="quiet"
                        onClick={() => {
                          setTarget(message)
                          setReason('')
                        }}
                      >
                        {t('chat_moderate')}
                      </Button>
                    </Show>
                  </div>
                </Show>
              </div>
            </li>
          )}
        </For>
      </ul>
      <Show when={controlFailed()}>
        <p class="social-error" role="alert">
          {t('social_action_failed')}
        </p>
      </Show>
      <Show when={target()}>
        {message => (
          <div class="social-chat-moderation">
            <strong>{message().player.displayName}</strong>
            <TextInput
              label={t('chat_reason')}
              maxlength="200"
              aria-invalid={reasonSize().tooLong ? 'true' : undefined}
              aria-describedby={reasonSize().tooLong ? 'chat-reason-size-error' : undefined}
              value={reason()}
              onInput={event => setReason(event.currentTarget.value)}
            />
            <Show when={reasonSize().nearLimit}>
              <small>
                {reasonSize().characters} {t('chat_characters')}
              </small>
            </Show>
            <Show when={reasonSize().tooLong}>
              <p id="chat-reason-size-error" role="alert">
                {t('chat_reason_too_long')}
              </p>
            </Show>
            <div class="social-actions">
              <For each={['delete_message', 'restrict', 'remove', 'restore'] as const}>
                {action => (
                  <Button
                    variant={action === 'restore' ? 'secondary' : 'danger'}
                    disabled={
                      !reason().trim() || reasonSize().tooLong || chat.pending() || !chat.ready() || !connected()
                    }
                    onClick={() => moderate(action)}
                  >
                    {t(
                      (
                        {
                          delete_message: 'chat_delete',
                          restrict: 'chat_restrict',
                          remove: 'chat_remove',
                          restore: 'chat_restore',
                        } as const
                      )[action],
                    )}
                  </Button>
                )}
              </For>
              <Button variant="quiet" onClick={() => setTarget(null)}>
                {t('cancel')}
              </Button>
            </div>
          </div>
        )}
      </Show>
      <Show when={chat.error()}>
        <div class="social-error" role="alert">
          <span>
            {t(
              chat.error() === 'changed'
                ? 'chat_changed'
                : chat.error() === 'rejected'
                  ? 'chat_update_failed'
                  : chat.error() === 'write'
                    ? 'chat_unconfirmed'
                    : 'chat_load_failed',
            )}
          </span>
          <Button
            variant="secondary"
            disabled={!connected() && chat.error() === 'write'}
            onClick={() => (chat.error() === 'write' ? chat.retry() : void chat.refresh())}
          >
            {t('retry')}
          </Button>
        </div>
      </Show>
      <Show when={!props.readOnly && !chat.blocked()} fallback={<p>{t('chat_read_only')}</p>}>
        <div class="social-chat-quick">
          <For each={Object.keys(quickLabels) as QuickMessageKey[]}>
            {key => (
              <Button
                variant="quiet"
                disabled={!chat.ready() || chat.pending() || !connected()}
                onClick={() => chat.send({ quickKey: key })}
              >
                {t(quickLabels[key])}
              </Button>
            )}
          </For>
        </div>
        <form class="social-chat-composer" onSubmit={send}>
          <label>
            {t('chat_message')}
            <textarea
              aria-label={t('chat_message')}
              aria-describedby={messageSize().tooLong ? 'chat-message-size-error' : undefined}
              aria-invalid={messageSize().tooLong ? 'true' : undefined}
              value={text()}
              maxlength="512"
              onInput={event => setText(event.currentTarget.value)}
            />
            <Show when={messageSize().nearLimit}>
              <small>
                {messageSize().characters} {t('chat_characters')}
              </small>
            </Show>
            <Show when={messageSize().tooLong}>
              <span id="chat-message-size-error" role="alert">
                {t('chat_too_long')}
              </span>
            </Show>
          </label>
          <Button
            type="submit"
            variant="primary"
            disabled={!chat.ready() || chat.pending() || !connected() || !text().trim() || messageSize().tooLong}
          >
            {t('chat_send')}
          </Button>
        </form>
        <Show when={chat.pending()}>
          <p role="status">{t('chat_waiting')}</p>
        </Show>
      </Show>
    </section>
  )
}
