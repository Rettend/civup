import type { DiscordRelationshipOperation, DiscordSnapshot, DiscordSocialAction } from '../platform/native-voice'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import { Button } from '../components/ui/Button'
import { IconButton } from '../components/ui/IconButton'
import { TextInput } from '../components/ui/TextInput'
import { t } from './i18n'

const labels = {
  accept: 'social_accept',
  reject: 'social_decline',
  cancel: 'social_cancel_request',
  block: 'voice_discord_block',
  unblock: 'voice_discord_unblock',
  remove: 'voice_discord_remove_friend',
  invite: 'social_invite',
  joinRequest: 'voice_join_request',
} as const satisfies Record<DiscordRelationshipOperation, Parameters<typeof t>[0]>

/** Ephemeral full Discord relationships. Never adds rows to CivUp's stored friends. */
export function DiscordSocialPanel(props: {
  snapshot: DiscordSnapshot | null
  pending: boolean
  failed: boolean
  onAction: (action: DiscordSocialAction) => void
  adding?: boolean
}) {
  const [username, setUsername] = createSignal('')
  const [adding, setAdding] = createSignal(false)
  const [options, setOptions] = createSignal<string | null>(null)
  const [blocking, setBlocking] = createSignal<string | null>(null)
  const owner = createMemo(() => props.snapshot?.ownerId)
  const friends = createMemo(
    () => new Map((props.snapshot?.friends ?? []).map(friend => [friend.relationshipId, friend])),
  )
  const invites = createMemo(() => new Map((props.snapshot?.invites ?? []).map(invite => [invite.inviteId, invite])))
  createEffect(owner, () => {
    setUsername('')
    setAdding(false)
    setOptions(null)
    setBlocking(null)
  })
  return (
    <>
      <Show when={props.failed}>
        <p role="alert">{t('social_action_failed')}</p>
      </Show>
      <Show when={props.snapshot?.status === 'ready' && props.snapshot.capabilities.friends}>
        <section class="discord-friends">
          <div class="social-panel-toolbar">
            <h3>{t('voice_discord_friends')}</h3>
            <Show when={props.adding === undefined}>
              <IconButton
                label={t(adding() ? 'social_close_add_friend' : 'social_add_friend')}
                aria-expanded={adding() ? 'true' : 'false'}
                onClick={() => setAdding(value => !value)}
              >
                <span class={adding() ? 'i-ph-x-bold' : 'i-ph-plus-bold'} aria-hidden="true" />
              </IconButton>
            </Show>
          </div>
          <Show when={props.adding ?? adding()}>
            <form
              class="social-search"
              onSubmit={event => {
                event.preventDefault()
                const value = username().trim()
                if (value && value.length <= 64) props.onAction({ type: 'friendRequest', username: value })
              }}
            >
              <div>
                <TextInput
                  label={t('voice_discord_username')}
                  required
                  maxlength="64"
                  autocomplete="off"
                  value={username()}
                  onInput={event => setUsername(event.currentTarget.value)}
                />
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={props.pending || !username().trim() || username().trim().length > 64}
                >
                  {t('social_add_friend')}
                </Button>
              </div>
            </form>
          </Show>
          <ul class="social-list">
            <For each={[...friends().keys()]}>
              {id => (
                <Show when={friends().get(id)}>
                  {friend => (
                    <li class="social-card">
                      <div class="social-friend-heading">
                        <div class="social-player">
                          <Show
                            when={friend().avatarUrl}
                            fallback={
                              <span class="social-avatar-fallback" aria-hidden="true">
                                {friend().displayName.slice(0, 1)}
                              </span>
                            }
                          >
                            <img src={friend().avatarUrl!} alt="" referrerpolicy="no-referrer" />
                          </Show>
                          <span>
                            <strong>{friend().displayName}</strong>
                            <small>@{friend().username}</small>
                          </span>
                        </div>
                        <IconButton
                          label={t('social_friend_options')}
                          aria-expanded={options() === id ? 'true' : 'false'}
                          onClick={() => {
                            setOptions(value => (value === id ? null : id))
                            setBlocking(null)
                          }}
                        >
                          <span class="i-ph-dots-three-bold" aria-hidden="true" />
                        </IconButton>
                      </div>
                      <span class="social-presence" data-online={friend().online ? 'true' : 'false'}>
                        {t(
                          friend().playing
                            ? 'social_in_game'
                            : friend().online
                              ? 'social_online'
                              : 'social_offline_hidden',
                        )}
                      </span>
                      <Show when={friend().kind === 'incoming' || friend().kind === 'outgoing'}>
                        <small>{t(friend().kind === 'incoming' ? 'social_incoming' : 'social_outgoing')}</small>
                      </Show>
                      <div class="social-actions">
                        <For
                          each={friend().operations.filter(
                            operation =>
                              (!['invite', 'joinRequest'].includes(operation) ||
                                props.snapshot?.capabilities.invites) &&
                              (operation !== 'block' || blocking() !== id) &&
                              (!['remove', 'block', 'unblock'].includes(operation) || options() === id),
                          )}
                        >
                          {operation => (
                            <Button
                              variant={operation === 'block' || operation === 'remove' ? 'danger' : 'quiet'}
                              disabled={props.pending}
                              onClick={() => {
                                if (operation === 'block') setBlocking(id)
                                else props.onAction({ type: 'relationship', relationshipId: id, operation })
                              }}
                            >
                              {t(labels[operation])}
                            </Button>
                          )}
                        </For>
                      </div>
                      <Show when={blocking() === id}>
                        <p>{t('voice_discord_block_confirm')}</p>
                        <div class="social-actions">
                          <Button
                            variant="danger"
                            disabled={props.pending}
                            onClick={() => {
                              props.onAction({ type: 'relationship', relationshipId: id, operation: 'block' })
                              setBlocking(null)
                            }}
                          >
                            {t('voice_discord_block')}
                          </Button>
                          <Button variant="quiet" onClick={() => setBlocking(null)}>
                            {t('cancel')}
                          </Button>
                        </div>
                      </Show>
                    </li>
                  )}
                </Show>
              )}
            </For>
          </ul>
          <Show when={!props.snapshot?.friends.length}>
            <p>{t('voice_discord_friends_empty')}</p>
          </Show>
          <Show when={props.snapshot?.capabilities.invites}>
            <ul class="social-list">
              <For each={[...invites().keys()]}>
                {id => (
                  <Show when={invites().get(id)}>
                    {invite => (
                      <li class="social-card">
                        <strong>{invite().displayName}</strong>
                        <Show when={invite().operations.includes('accept')}>
                          <Button
                            variant="secondary"
                            disabled={props.pending}
                            onClick={() => props.onAction({ type: 'invite', inviteId: id, operation: 'accept' })}
                          >
                            {t(invite().kind === 'joinRequest' ? 'voice_allow_join_request' : 'social_accept_invite')}
                          </Button>
                        </Show>
                      </li>
                    )}
                  </Show>
                )}
              </For>
            </ul>
          </Show>
        </section>
      </Show>
    </>
  )
}
