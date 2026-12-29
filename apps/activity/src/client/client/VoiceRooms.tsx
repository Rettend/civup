import type { DiscordMember, DiscordRosterMember, DiscordSnapshot } from '../platform/native-voice'
import type { VoiceRoomKey } from '@civup/session'
import { For, Show } from 'solid-js'
import { t } from './i18n'
import { VoiceMember } from './VoiceMember'
import { voiceRoomName } from './VoiceVenue'

export function isVoiceRoom(key: string): key is VoiceRoomKey {
  return key === 'all' || key === 'team:0' || key === 'team:1'
}

export function VoiceRooms(props: {
  snapshot: DiscordSnapshot | null
  roomKeys: VoiceRoomKey[]
  roster: DiscordRosterMember[]
  pending: boolean
  canJoin: boolean
  canMove: boolean
  canModerate: (playerId: string) => boolean
  onJoin: (room: VoiceRoomKey) => void
  onMove: (room: VoiceRoomKey) => void
  onPeer: (member: DiscordMember, change: { muted?: boolean; volume?: number }, snapshot: DiscordSnapshot) => void
  onRemove: (playerId: string, reason: string, snapshot: DiscordSnapshot) => Promise<boolean>
}) {
  const room = (key: VoiceRoomKey) => props.snapshot?.rooms.find(value => value.key === key)
  const current = (key: VoiceRoomKey) => props.snapshot?.callStatus === 'connected' && props.snapshot.roomKey === key
  const allObserved = () => props.roomKeys.length > 0 && props.roomKeys.every(key => room(key)?.observed === true)
  const disconnected = () => {
    const actual = new Set(props.snapshot?.rooms.flatMap(value => value.members.map(member => member.playerId)) ?? [])
    const roster = new Map((props.snapshot?.disconnected ?? []).map(member => [member.playerId, member]))
    for (const member of props.roster) if (!roster.has(member.playerId)) roster.set(member.playerId, member)
    return [...roster.values()].filter(member => !actual.has(member.playerId))
  }
  return (
    <>
      <ul class="voice-room-list">
        <For each={props.roomKeys}>
          {key => (
            <li class="voice-room" data-current={current(key) ? '' : undefined}>
              <button
                type="button"
                class="voice-room-choice"
                aria-label={voiceRoomName(key)}
                aria-current={current(key) ? 'true' : undefined}
                disabled={
                  props.pending ||
                  (!props.canMove && !props.canJoin) ||
                  (props.canMove && props.snapshot?.roomKey === key)
                }
                onClick={() => (props.canMove ? props.onMove(key) : props.onJoin(key))}
              >
                <span class={current(key) ? 'i-ph:speaker-high-fill' : 'i-ph:speaker-simple-none'} aria-hidden="true" />
                <span class="voice-room-name">{voiceRoomName(key)}</span>
                <Show when={room(key)?.members.length}>
                  <span class="voice-room-count" aria-hidden="true">
                    {room(key)!.members.length}
                  </span>
                </Show>
                <Show when={!current(key)}>
                  <span class="voice-room-enter i-ph:sign-in" aria-hidden="true" />
                </Show>
              </button>
              <Show when={room(key)?.members.length}>
                <ul class="voice-member-list">
                  <For each={room(key)?.members.map(member => member.memberId) ?? []}>
                    {id => (
                      <Show when={room(key)?.members.find(member => member.memberId === id)}>
                        {member => (
                          <li>
                            <VoiceMember
                              member={member()}
                              snapshot={props.snapshot}
                              pending={props.pending}
                              canModerate={props.canModerate(member().playerId)}
                              onPeer={props.onPeer}
                              onRemove={props.onRemove}
                            />
                          </li>
                        )}
                      </Show>
                    )}
                  </For>
                </ul>
              </Show>
            </li>
          )}
        </For>
      </ul>
      <Show when={disconnected().length}>
        <section class="voice-roster">
          <h3>{t(allObserved() ? 'voice_disconnected_players' : 'players')}</h3>
          <ul class="voice-member-list">
            <For each={disconnected().map(member => member.playerId)}>
              {id => (
                <Show when={disconnected().find(member => member.playerId === id)}>
                  {member => (
                    <li>
                      <VoiceMember
                        member={member()}
                        snapshot={props.snapshot}
                        dimmed
                        presence={allObserved() ? 'disconnected' : 'unknown'}
                        pending={props.pending}
                        canModerate={false}
                        onPeer={props.onPeer}
                        onRemove={props.onRemove}
                      />
                    </li>
                  )}
                </Show>
              )}
            </For>
          </ul>
        </section>
      </Show>
    </>
  )
}
