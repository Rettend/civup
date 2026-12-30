import type { FriendFilter, InboxFilter } from './social-state'
import type { Friendship, InboxItem, NotificationEvent, PresenceVisibility, SocialPlayer } from '@civup/session'
import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { SkeletonRows } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { Dropdown } from '../components/ui/Dropdown'
import { IconButton } from '../components/ui/IconButton'
import { Tabs } from '../components/ui/Tabs'
import { TextInput } from '../components/ui/TextInput'
import { DiscordSocialPanel } from './DiscordSocialPanel'
import { t } from './i18n'
import { A } from './Link'
import { locale } from './preferences'
import { social, startSocialPresence } from './social-state'
import { useVoice } from './VoiceProvider'
import './social.css'

export const notificationLabels: Record<NotificationEvent, Parameters<typeof t>[0]> = {
  friend_request: 'social_friend_request',
  friend_accepted: 'social_friend_accepted',
  invite: 'social_match_invite',
  result_reported: 'social_result_reported',
  result_revised: 'social_result_revised',
  ready_check: 'social_ready_check',
  rank_increase: 'social_rank_increase',
  division_change: 'social_division_change',
  voice_join: 'social_voice_join',
  opponent_join: 'social_opponent_join',
  reminder: 'social_reminder',
  friend_live: 'social_friend_live',
}

/** Mount once above routes; embedded clients pass their verified Activity identity. */
export function SocialRuntime(props: {
  playerId: string | null
  sessionId?: string | null
  sessionPhase?: string | null
}) {
  const playerId = createMemo(() => props.playerId)
  let currentId: string | null = null
  let heartbeat: ReturnType<typeof startSocialPresence> | undefined
  createEffect(
    () => ({ id: playerId(), session: props.sessionId ?? null, phase: props.sessionPhase ?? null }),
    ({ id, session, phase }) => {
      if (id !== currentId) {
        heartbeat?.()
        heartbeat = undefined
        currentId = id
      }
      social.identify(id)
      social.setSessionContext(id ? session : null, id ? phase : null)
      if (!id) return
      if (heartbeat) heartbeat.update()
      else heartbeat = startSocialPresence(social.sessionId, undefined, social.sessionPhase)
    },
  )
  onSettled(() => () => {
    heartbeat?.()
    social.dispose()
  })
  return null
}

function Player(props: { player: SocialPlayer }) {
  return (
    <A href={`/p/${encodeURIComponent(props.player.playerId)}`} class="social-player">
      <Show
        when={props.player.avatarUrl}
        fallback={
          <span class="social-avatar-fallback" aria-hidden="true">
            {props.player.displayName.slice(0, 1)}
          </span>
        }
      >
        <img src={props.player.avatarUrl!} alt="" referrerpolicy="no-referrer" />
      </Show>
      <span>
        <strong>{props.player.displayName}</strong>
        <Show when={props.player.username}>
          <small>@{props.player.username}</small>
        </Show>
      </span>
    </A>
  )
}

export function SocialActionError(props: { keys: string[]; onRetry?: () => void }) {
  return (
    <Show when={social.errors().some(key => props.keys.includes(key))}>
      <div class="social-error" role="alert">
        <span>{t('social_action_failed')}</span>
        <Show when={props.onRetry}>
          <Button variant="quiet" onClick={() => props.onRetry?.()}>
            {t('retry')}
          </Button>
        </Show>
      </div>
    </Show>
  )
}

function PlayerControls(props: { player: SocialPlayer }) {
  const control = () => social.controls().find(value => value.playerId === props.player.playerId)
  return (
    <div class="social-actions">
      <Button
        variant="quiet"
        disabled={social.pending().includes(`control:${props.player.playerId}`)}
        aria-pressed={control()?.muted ? 'true' : 'false'}
        onClick={() => void social.control(props.player.playerId, { muted: !control()?.muted })}
      >
        {t(control()?.muted ? 'social_unmute' : 'social_mute_me')}
      </Button>
      <Button
        variant="danger"
        disabled={social.pending().includes(`control:${props.player.playerId}`)}
        aria-pressed={control()?.blocked ? 'true' : 'false'}
        onClick={() => void social.control(props.player.playerId, { blocked: !control()?.blocked })}
      >
        {t(control()?.blocked ? 'social_unblock' : 'social_block')}
      </Button>
      <SocialActionError keys={[`control:${props.player.playerId}`]} />
    </div>
  )
}

function FriendRow(props: { friend: Friendship }) {
  const [invited, setInvited] = createSignal(false)
  const [options, setOptions] = createSignal(false)
  createEffect(social.sessionId, () => {
    setInvited(false)
  })
  const state = () => social.presence().find(value => value.playerId === props.friend.player.playerId)
  const busy = () =>
    social.pending().includes(`friend:${props.friend.id}`) ||
    social.pending().includes(`friend:${props.friend.player.playerId}`)
  const friendAction = (kind: 'accept' | 'dismiss' | 'remove') =>
    void social.friendAction(kind, kind === 'remove' ? props.friend.player.playerId : props.friend.id)
  return (
    <li class="social-card">
      <div class="social-friend-heading">
        <Player player={props.friend.player} />
        <IconButton
          label={t('social_friend_options')}
          aria-expanded={options() ? 'true' : 'false'}
          onClick={() => setOptions(value => !value)}
        >
          <span class="i-ph-dots-three-bold" aria-hidden="true" />
        </IconButton>
      </div>
      <Show when={props.friend.state === 'accepted'}>
        <span class="social-presence" data-online={state() ? 'true' : 'false'}>
          {t(
            state()
              ? (
                  {
                    online: 'social_online',
                    in_lobby: 'social_in_lobby',
                    drafting: 'social_drafting',
                    in_game: 'social_in_game',
                  } as const
                )[state()!.state]
              : 'social_offline_hidden',
          )}
        </span>
        <div class="social-actions">
          <Show when={social.sessionId()}>
            <Button
              variant="quiet"
              disabled={
                !social.sessionId() || invited() || social.pending().includes(`invite:${props.friend.player.playerId}`)
              }
              onClick={() => {
                const identity = social.captureIdentity()
                const session = social.sessionId()
                void social.invite(props.friend.player.playerId).then(ok => {
                  if (ok && social.isCurrent(identity) && social.sessionId() === session) setInvited(true)
                })
              }}
            >
              {t(invited() ? 'social_invite_saved' : 'social_invite')}
            </Button>
          </Show>
          <Show when={state()?.sessionId}>
            <A class="social-quiet-link" href={`/match/${encodeURIComponent(state()!.sessionId!)}`}>
              {t('social_view_match')}
            </A>
          </Show>
        </div>
      </Show>
      <Show when={props.friend.state === 'incoming'}>
        <div class="social-actions">
          <Button variant="secondary" disabled={busy()} onClick={() => friendAction('accept')}>
            {t('social_accept')}
          </Button>
          <Button variant="quiet" disabled={busy()} onClick={() => friendAction('dismiss')}>
            {t('social_decline')}
          </Button>
        </div>
      </Show>
      <Show when={props.friend.state === 'outgoing'}>
        <Button variant="quiet" disabled={busy()} onClick={() => friendAction('dismiss')}>
          {t('social_cancel_request')}
        </Button>
      </Show>
      <Show when={options()}>
        <div class="social-friend-options">
          <Show when={props.friend.state === 'accepted'}>
            <Button variant="danger" disabled={busy()} onClick={() => friendAction('remove')}>
              {t('social_remove_friend')}
            </Button>
          </Show>
          <PlayerControls player={props.friend.player} />
        </div>
      </Show>
      <SocialActionError
        keys={[
          `friend:${props.friend.id}`,
          `friend:${props.friend.player.playerId}`,
          `invite:${props.friend.player.playerId}`,
        ]}
      />
    </li>
  )
}

export function FriendsPanel() {
  const voice = useVoice()
  const [filter, setFilter] = createSignal<FriendFilter>('accepted')
  const [adding, setAdding] = createSignal(false)
  const [query, setQuery] = createSignal('')
  const [searched, setSearched] = createSignal(false)
  const [requested, setRequested] = createSignal<string[]>([])
  const reload = () => {
    void social.loadFriends(filter(), false, true)
    void social.loadControls(true)
  }
  createEffect(
    () => ({ value: filter(), generation: social.identityGeneration() }),
    ({ value }) => {
      untrack(() => {
        void social.loadFriends(value)
        void social.loadControls()
      })
    },
  )
  createEffect(social.identityGeneration, () => {
    setQuery('')
    setSearched(false)
    setRequested([])
    setAdding(false)
  })
  onSettled(() => {
    const focus = () => {
      void social.loadFriends(filter())
      void social.loadControls()
    }
    window.addEventListener('focus', focus)
    return () => window.removeEventListener('focus', focus)
  })
  return (
    <div class="social-panel-content">
      <div class="social-panel-toolbar">
        <Tabs
          value={filter()}
          onChange={setFilter}
          options={(['accepted', 'incoming', 'outgoing'] as const).map(value => ({
            value,
            label: t(
              ({ accepted: 'friends', incoming: 'social_incoming', outgoing: 'social_outgoing' } as const)[value],
            ),
          }))}
        />
        <IconButton
          label={t(adding() ? 'social_close_add_friend' : 'social_add_friend')}
          aria-expanded={adding() ? 'true' : 'false'}
          onClick={() => setAdding(value => !value)}
        >
          <span class={adding() ? 'i-ph-x-bold' : 'i-ph-plus-bold'} aria-hidden="true" />
        </IconButton>
        <IconButton label={t('refresh')} onClick={reload}>
          <span class="i-ph-arrow-clockwise-bold" aria-hidden="true" />
        </IconButton>
      </div>
      <Show when={adding()}>
        <form
          class="social-search"
          onSubmit={event => {
            event.preventDefault()
            if (!/^[A-Za-z0-9_.]{2,32}$/.test(query().trim())) return
            setSearched(true)
            void social.search(query().trim())
          }}
        >
          <div>
            <TextInput
              label={t('social_find_username')}
              minlength="2"
              maxlength="32"
              pattern="[A-Za-z0-9_.]{2,32}"
              required
              autocomplete="off"
              value={query()}
              onInput={event => {
                setQuery(event.currentTarget.value)
                setSearched(false)
              }}
            />
            <Button
              type="submit"
              variant="secondary"
              disabled={social.pending().includes('search') || !/^[A-Za-z0-9_.]{2,32}$/.test(query().trim())}
            >
              {t('search')}
            </Button>
          </div>
        </form>
        <Show when={searched()}>
          <ul class="social-list">
            <For each={social.searchResults()}>
              {player => (
                <li class="social-card">
                  <Player player={player} />
                  <Button
                    variant="secondary"
                    disabled={
                      requested().includes(player.playerId) ||
                      social.friends().accepted.items.some(friend => friend.player.playerId === player.playerId) ||
                      social.friends().outgoing.items.some(friend => friend.player.playerId === player.playerId) ||
                      social.controls().some(control => control.playerId === player.playerId && control.blocked) ||
                      social.pending().includes(`friend:${player.playerId}`)
                    }
                    onClick={() =>
                      void social.friendAction('request', player.playerId).then(ok => {
                        if (ok) setRequested(previous => [...previous, player.playerId])
                      })
                    }
                  >
                    {t(requested().includes(player.playerId) ? 'social_request_saved' : 'social_add_friend')}
                  </Button>
                  <PlayerControls player={player} />
                  <SocialActionError keys={[`friend:${player.playerId}`]} />
                </li>
              )}
            </For>
          </ul>
          <Show when={!social.pending().includes('search') && !social.searchResults().length}>
            <p>{t('no_results')}</p>
          </Show>
          <SocialActionError keys={['search']} onRetry={() => void social.search(query().trim())} />
        </Show>
      </Show>
      <Show when={!social.friends()[filter()].items.length && social.pending().includes(`friends:${filter()}`)}>
        <SkeletonRows count={4} height={56} />
      </Show>
      <SocialActionError keys={[`friends:${filter()}`, 'controls', 'presence']} onRetry={reload} />
      <ul class="social-list">
        <For each={social.friends()[filter()].items}>{friend => <FriendRow friend={friend} />}</For>
      </ul>
      <Show when={!social.friends()[filter()].items.length && !social.pending().includes(`friends:${filter()}`)}>
        <p>{t('social_no_friends')}</p>
      </Show>
      <Show when={social.friends()[filter()].nextCursor}>
        <Button
          variant="quiet"
          disabled={social.pending().includes(`friends:${filter()}`)}
          onClick={() => void social.loadFriends(filter(), true)}
        >
          {t('social_load_more')}
        </Button>
      </Show>
      <DiscordSocialPanel
        adding={adding()}
        snapshot={voice?.owned() ?? null}
        pending={voice?.pending() ?? false}
        failed={!!voice?.errorCode()}
        onAction={action => {
          if (voice) void voice.act(action, voice.owned())
        }}
      />
    </div>
  )
}

export function SocialPrivacySettings() {
  const voice = useVoice()
  createEffect(social.identityGeneration, () => {
    void social.loadControls()
  })
  return (
    <section class="social-privacy">
      <h2>{t('settings_privacy')}</h2>
      <Show when={social.identity()} fallback={<p>{t('social_sign_in')}</p>}>
        <Dropdown
          label={t('social_presence_visibility')}
          value={social.visibility()}
          tone="neutral"
          disabled={social.pending().includes('privacy')}
          options={[
            { value: 'friends', label: t('friends') },
            { value: 'everyone', label: t('social_everyone') },
            { value: 'nobody', label: t('social_nobody') },
          ]}
          onChange={value => void social.saveVisibility(value as PresenceVisibility)}
        />
        <SocialActionError keys={['privacy', 'me']} />
        <SocialActionError keys={['controls']} onRetry={() => void social.loadControls(true)} />
        <Show when={social.controls().length}>
          <h3>{t('social_muted_blocked')}</h3>
          <ul class="social-list">
            <For each={social.controls()}>
              {player => (
                <li class="social-card">
                  <Player player={player} />
                  <PlayerControls player={player} />
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
      <Show when={voice?.owned()?.status === 'ready' && voice?.owned()?.capabilities.presence}>
        <Button
          variant="secondary"
          disabled={voice?.pending()}
          onClick={() => {
            if (voice) void voice.act({ type: 'privacy', visible: false }, voice.owned())
          }}
        >
          {t('voice_hide_activity')}
        </Button>
        <Show when={voice?.errorCode()}>
          <p role="alert">{t('social_action_failed')}</p>
        </Show>
      </Show>
    </section>
  )
}

export function InboxPanel(props: { onOpenMatch: (sessionId: string) => void }) {
  const [filter, setFilter] = createSignal<InboxFilter>('all')
  const refresh = () => void social.loadInbox(filter(), false, true)
  createEffect(
    () => ({ value: filter(), generation: social.identityGeneration() }),
    ({ value }) => {
      void social.loadInbox(value)
    },
  )
  let disposed = false
  onSettled(() => {
    const focus = () => void social.loadInbox(filter())
    window.addEventListener('focus', focus)
    return () => {
      disposed = true
      window.removeEventListener('focus', focus)
    }
  })
  const respond = async (item: InboxItem, response: 'accept' | 'decline') => {
    const version = social.captureIdentity()
    const result = await social.respond(item, response)
    if (!disposed && social.isCurrent(version) && result && result !== true && response === 'accept')
      props.onOpenMatch(result.sessionId)
  }
  const date = (value: number) =>
    new Intl.DateTimeFormat(locale(), { dateStyle: 'medium', timeStyle: 'short' }).format(value)
  return (
    <div class="social-panel-content">
      <div class="social-panel-toolbar">
        <Tabs
          value={filter()}
          onChange={setFilter}
          options={(['all', 'unread', 'actionable'] as const).map(value => ({
            value,
            label: t(
              ({ all: 'social_all', unread: 'social_unread', actionable: 'social_action_needed' } as const)[value],
            ),
          }))}
        />
        <IconButton label={t('refresh')} disabled={social.pending().includes(`inbox:${filter()}`)} onClick={refresh}>
          <span class="i-ph-arrow-clockwise-bold" aria-hidden="true" />
        </IconButton>
      </div>
      <SocialActionError keys={[`inbox:${filter()}`, 'counts']} onRetry={refresh} />
      <Show when={!social.inbox()[filter()].items.length && social.pending().includes(`inbox:${filter()}`)}>
        <SkeletonRows count={4} height={72} />
      </Show>
      <ul class="social-list">
        <For each={social.inbox()[filter()].items}>
          {item => (
            <li class="social-card social-inbox-item" data-unread={!item.readAt ? 'true' : 'false'}>
              <div class="social-item-heading">
                <strong>{t(notificationLabels[item.event])}</strong>
                <time datetime={new Date(item.createdAt).toISOString()}>{date(item.createdAt)}</time>
              </div>
              <Show when={item.payload.fromPlayerId}>
                <A href={`/p/${encodeURIComponent(String(item.payload.fromPlayerId))}`}>{t('profile')}</A>
              </Show>
              <div class="social-actions">
                <Show when={!item.readAt}>
                  <IconButton
                    label={t('social_mark_read')}
                    disabled={social.pending().includes(`read:${item.id}`)}
                    onClick={() => void social.markRead(item.id)}
                  >
                    <span class="i-ph-check-bold" aria-hidden="true" />
                  </IconButton>
                </Show>
                <Show
                  when={
                    item.actionable && item.actionId && (item.event === 'friend_request' || item.event === 'invite')
                  }
                >
                  <Button
                    variant="secondary"
                    disabled={social.pending().includes(`inbox-action:${item.id}`)}
                    onClick={() => void respond(item, 'accept')}
                  >
                    {t(item.event === 'invite' ? 'social_accept_invite' : 'social_accept')}
                  </Button>
                  <Button
                    variant="quiet"
                    disabled={social.pending().includes(`inbox-action:${item.id}`)}
                    onClick={() => void respond(item, 'decline')}
                  >
                    {t('social_decline')}
                  </Button>
                </Show>
                <Show when={typeof item.payload.sessionId === 'string'}>
                  <Button variant="quiet" onClick={() => props.onOpenMatch(String(item.payload.sessionId))}>
                    {t('social_view_match')}
                  </Button>
                </Show>
              </div>
              <SocialActionError keys={[`read:${item.id}`, `inbox-action:${item.id}`]} />
            </li>
          )}
        </For>
      </ul>
      <Show when={!social.inbox()[filter()].items.length && !social.pending().includes(`inbox:${filter()}`)}>
        <p>{t('social_inbox_empty')}</p>
      </Show>
      <Show when={social.inbox()[filter()].nextCursor}>
        <Button
          variant="quiet"
          disabled={social.pending().includes(`inbox:${filter()}`)}
          onClick={() => void social.loadInbox(filter(), true)}
        >
          {t('social_load_more')}
        </Button>
      </Show>
    </div>
  )
}
