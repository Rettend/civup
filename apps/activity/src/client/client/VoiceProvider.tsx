import type { MatchController } from './match-controller'
import type { VoiceNativeServices, VoiceRuntime } from './voice-runtime'
import type { ParentProps } from 'solid-js'
import { createContext, createEffect, createMemo, latest, onSettled, untrack, useContext } from 'solid-js'
import { account } from './account'
import { inQuietHours } from './notification-dispatcher'
import { localDelivery } from './notification-runtime'
import { social } from './social-state'
import { createVoiceCueTracker } from './voice-cues'
import { createVoiceRuntime } from './voice-runtime'
import { voiceVenueServices } from './voice-services'

const VoiceContext = createContext<VoiceRuntime | null>(null)
export const useVoice = () => useContext(VoiceContext)

export function VoiceProvider(props: ParentProps<{ matches: MatchController; native: VoiceNativeServices | null }>) {
  const matches = untrack(() => props.matches)
  const runtime = createVoiceRuntime({
    native: untrack(() => props.native),
    venue: voiceVenueServices,
    matches,
    identity: () => latest(account),
  })
  createEffect(
    () => ({
      user: account()?.accountId,
      player: account()?.playerId,
      id: matches.selected()?.session.sessionId ?? null,
    }),
    ({ id }) => {
      untrack(() => runtime.select(id))
    },
  )
  createEffect(matches.voice, value => {
    if (value) runtime.venue.receive(value)
  })
  const binding = createMemo(() =>
    JSON.stringify([
      account()?.accountId,
      matches.selected()?.session.sessionId,
      matches.busy(),
      runtime.snapshot()?.ownerId,
      runtime.snapshot()?.status,
      runtime.snapshot()?.sessionId,
      runtime.snapshot()?.capabilities.voice,
    ]),
  )
  createEffect(binding, () => {
    untrack(() => {
      void runtime.syncBinding()
    })
  })

  const cues = createVoiceCueTracker()
  createEffect(
    () => ({ snapshot: runtime.owned(), placement: matches.voice()?.placement, joining: runtime.joinPending() }),
    ({ snapshot, placement, joining }) => {
      if (!snapshot) {
        cues.reset()
        return
      }
      const room = snapshot.rooms.find(value => value.key === snapshot.roomKey)
      const team = (id: string) => {
        const key = placement?.roomsByPlayerId[id]
        return key === 'team:0' ? 0 : key === 'team:1' ? 1 : null
      }
      const event = cues.accept({
        owner: snapshot.ownerId,
        sessionId: snapshot.sessionId,
        playerId: snapshot.playerId ?? '',
        connected: snapshot.status === 'ready' && snapshot.callStatus === 'connected',
        joined: joining || ['connected', 'joining', 'moving'].includes(snapshot.callStatus),
        room:
          snapshot.roomKey === 'all' || snapshot.roomKey === 'team:0' || snapshot.roomKey === 'team:1'
            ? snapshot.roomKey
            : null,
        members: (room?.members ?? []).map(member => ({
          playerId: member.playerId,
          role: member.role,
          assignedTeam: team(member.playerId),
        })),
      })
      if (!event) return
      const owner = snapshot.accountId
      const identity = social.captureIdentity()
      const current = () =>
        untrack(() => {
          const preferences = latest(social.preferences)
          return (
            latest(() => account()?.accountId) === owner &&
            social.isCurrent(identity) &&
            latest(() => runtime.owned()?.ownerId) === snapshot.ownerId &&
            preferences?.channels[event]?.includes('sound') === true &&
            !inQuietHours(Date.now(), preferences.quietHours)
          )
        })
      if (current()) {
        void Promise.resolve(
          localDelivery.adapter.deliver(
            'sound',
            {
              keys: [],
              event,
              createdAt: Date.now(),
              channels: ['sound'],
            },
            current,
          ),
        ).catch(error => console.error('Voice cue unavailable', error))
      }
    },
  )
  onSettled(() => {
    void runtime.start()
    return () => runtime.dispose()
  })
  return <VoiceContext value={runtime}>{props.children}</VoiceContext>
}
