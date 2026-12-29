import type { DiscordSnapshot } from '../platform/native-voice'
import type { VoiceRuntime } from './voice-runtime'
import type { VoiceRoomKey } from '@civup/session'
import { useLocation, useNavigate } from '@solidjs/router'
import { createEffect, createMemo, createSignal, latest, onSettled, Show, untrack } from 'solid-js'
import { Button } from '~/client/components/ui/Button'
import { IconButton } from '~/client/components/ui/IconButton'
import { account } from './account'
import { t } from './i18n'
import { canModerateChat } from './MatchChat'
import { useMatches } from './MatchProvider'
import { localDelivery } from './notification-runtime'
import { isVoiceUnavailable, voiceErrorMessage } from './voice-messages'
import { isVoiceSpeaking } from './voice-speaking'
import { VoiceConnection, voiceProblemCode } from './VoiceConnection'
import { VoiceControls, VoiceSettingsButton } from './VoiceControls'
import { VoiceDockView } from './VoiceDockView'
import { useVoice } from './VoiceProvider'
import { isVoiceRoom, VoiceRooms } from './VoiceRooms'
import { VoiceVenueLinks, voiceRoomName } from './VoiceVenue'

export function VoiceDock() {
  const voice = useVoice()
  return <Show when={voice}>{runtime => <VoiceDockContent voice={runtime()} />}</Show>
}

function VoiceDockContent(props: { voice: VoiceRuntime }) {
  const voice = untrack(() => props.voice)
  const matches = useMatches()
  const navigate = useNavigate()
  const location = useLocation()
  let navigation = 0
  const route = () => `${location.pathname}${location.search}${location.hash}`
  createEffect(route, () => {
    navigation++
  })
  const [expanded, setExpanded] = createSignal(false)
  const call = () => voice.owned()
  const display = () => {
    const value = call()
    const selected = matches.selected()
    return value && (!selected || selected.session.sessionId === value.sessionId) ? value : null
  }
  const roomsAvailable = () => voice.venue.view()?.venue.kind === 'native'
  const canExpand = () => roomsAvailable() || voice.venue.view()?.venue.kind === 'external'
  const authorizing = () => voice.connecting() || ['authorizing', 'connecting'].includes(voice.snapshot()?.status ?? '')
  const joining = () => voice.joinPending() || authorizing() || voice.preparing()
  const canLeave = () =>
    voice.joinPending() ||
    voice.leavePending() ||
    voice.preparing() ||
    ['connected', 'joining', 'moving', 'error'].includes(call()?.callStatus ?? '')
  const canJoin = () =>
    voice.snapshot()?.available === true &&
    ['disabled', 'error', 'ready'].includes(voice.snapshot()?.status ?? '') &&
    (voice.snapshot()?.status !== 'ready' || voice.snapshot()?.capabilities.voice === true) &&
    roomsAvailable() &&
    voice.venue.view()?.canJoin === true &&
    !matches.busy() &&
    !voice.pending() &&
    !voice.connecting() &&
    !voice.joinPending() &&
    !voice.leavePending()
  const connected = () =>
    display()?.status === 'ready' && display()?.capabilities.voice === true && display()?.callStatus === 'connected'
  const roomKey = () => (isVoiceRoom(display()?.roomKey ?? '') ? (display()!.roomKey as VoiceRoomKey) : null)
  const members = () => display()?.rooms.find(room => room.key === roomKey())?.members ?? []
  const previewMembers = () =>
    connected()
      ? members()
      : [
          ...new Map(
            (display()?.rooms.flatMap(room => room.members) ?? []).map(member => [member.playerId, member]),
          ).values(),
        ]
  const idleLabel = () =>
    !matches.selected() && !canLeave()
      ? authorizing()
        ? t('cancel')
        : account() && voice.snapshot()?.available && voice.snapshot()?.status !== 'ready'
          ? t('voice_enable_discord')
          : `${t('settings')}: ${t('voice')}`
      : t(canExpand() ? 'voice_prepare' : voice.venue.view()?.venue.kind === 'disabled' ? 'voice_disabled' : 'voice')
  const roster = () =>
    (matches.selected()?.roster ?? []).map(member => ({
      playerId: member.playerId,
      displayName: member.displayName ?? t('voice_player'),
      avatarUrl: member.avatarUrl,
      role: 'player' as const,
    }))
  const canModerate = (targetId: string) => {
    const user = account()
    const selected = matches.selected()
    return (
      !!user &&
      !!selected &&
      canModerateChat(
        {
          playerId: user.playerId,
          isModerator: user.isModerator,
          hostId: selected.session.hostId,
          participantIds: selected.roster.map(member => member.playerId),
        },
        targetId,
      )
    )
  }
  const moderate = async (targetId: string, reason: string, captured: DiscordSnapshot) => {
    const current = call()
    if (
      !current ||
      captured.ownerId !== current.ownerId ||
      captured.accountId !== latest(account)?.accountId ||
      captured.playerId !== latest(account)?.playerId ||
      captured.sessionId !== matches.selected()?.session.sessionId ||
      captured.sessionId !== current.sessionId ||
      !current.rooms.some(room => room.members.some(member => member.playerId === targetId)) ||
      !canModerate(targetId)
    )
      return false
    return voice.venue.moderate(targetId, reason)
  }
  const join = (room?: VoiceRoomKey) => {
    void localDelivery.enableSound()
    void voice.requestJoin(voice.snapshot(), room)
  }
  const choose = async () => {
    const snapshot = call()
    const view = navigation
    const path = latest(route)
    const result = await matches.confirmVoiceSelection(() => voice.leave(snapshot))
    if (
      result?.isCurrent() &&
      view === navigation &&
      path === latest(route) &&
      snapshot?.accountId === latest(account)?.accountId
    )
      navigate(`/match/${encodeURIComponent(result.sessionId)}`)
  }
  const selection = createMemo(
    () => `${account()?.accountId}\0${account()?.playerId}\0${matches.selected()?.session.sessionId}`,
  )
  createEffect(selection, () => {
    setExpanded(false)
  })
  onSettled(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false)
    }
    window.addEventListener('keydown', close)
    return () => {
      navigation++
      window.removeEventListener('keydown', close)
    }
  })
  const joinVisible = () =>
    canLeave() ||
    (roomsAvailable() &&
      voice.snapshot()?.available === true &&
      (voice.snapshot()?.status !== 'ready' || voice.snapshot()?.capabilities.voice === true) &&
      voice.venue.view()?.canJoin === true)
  const single = () => !canExpand() && !joinVisible() && !previewMembers().length
  const toggle = () => {
    if (canExpand()) setExpanded(value => !value)
    else if (matches.selected()) navigate(`/match/${encodeURIComponent(matches.selected()!.session.sessionId)}`)
    else if (authorizing()) void voice.act({ type: 'disconnect' }, voice.snapshot())
    else if (account() && voice.snapshot()?.available && voice.snapshot()?.status !== 'ready')
      void voice.connect(voice.snapshot())
    else navigate('/settings/voice')
  }
  const unavailable = () => {
    const code = voiceProblemCode(voice)
    const message = isVoiceUnavailable(code) && !connected() ? voiceErrorMessage(code) : null
    return message ? t(message) : null
  }
  return (
    <VoiceDockView
      single={single()}
      unavailable={unavailable()}
      label={idleLabel()}
      icon={joining() ? 'pending' : connected() ? 'speaker' : 'headphones'}
      roomName={connected() && roomKey() ? voiceRoomName(roomKey()!) : null}
      members={previewMembers()}
      speaking={id => isVoiceSpeaking(display(), id, display()?.sessionId)}
      canExpand={canExpand()}
      expanded={expanded()}
      busy={joining()}
      onToggle={toggle}
      rooms={
        <Show
          when={roomsAvailable()}
          fallback={<VoiceVenueLinks state={voice.venue} onExternalOpen={() => voice.observeSession()} />}
        >
          <VoiceRooms
            snapshot={display()}
            roomKeys={voice.venue.view()?.roomKeys ?? []}
            roster={roster()}
            pending={voice.pending() || voice.venue.pending() || voice.joinPending() || voice.leavePending()}
            canJoin={canJoin()}
            canMove={connected() && voice.venue.view()?.canJoin === true}
            canModerate={canModerate}
            onJoin={join}
            onMove={room => {
              void voice.move(room, display())
            }}
            onPeer={(peer, change, snapshot) => {
              void voice.peer(peer, change, snapshot)
            }}
            onRemove={moderate}
          />
        </Show>
      }
      controls={
        <Show when={matches.selected() || canLeave()}>
          <div class="voice-dock-controls" role="group" aria-label={t('voice')}>
            <Show when={joinVisible()}>
              <VoiceControls
                canJoin={canJoin()}
                canLeave={canLeave()}
                canMute={connected()}
                canDeafen={connected()}
                muted={connected() ? call()!.selfMuted : null}
                deafened={connected() ? call()!.selfDeafened : null}
                speaking={isVoiceSpeaking(display(), display()?.playerId, display()?.sessionId)}
                joining={voice.joinPending()}
                onJoin={() => join()}
                onLeave={() => {
                  void voice.leave(voice.snapshot())
                }}
                onMute={() => {
                  const value = call()
                  if (value) void voice.act({ type: 'selfMute', muted: !value.selfMuted }, value)
                }}
                onDeafen={() => {
                  const value = call()
                  if (value) void voice.act({ type: 'selfDeafen', deafened: !value.selfDeafened }, value)
                }}
              />
            </Show>
            <VoiceSettingsButton onClick={() => navigate('/settings/voice')} />
          </div>
        </Show>
      }
      notices={
        <>
          <VoiceConnection voice={voice} compact join={roomsAvailable() && voice.venue.view()?.canJoin} />
          <Show when={voice.venue.failed()}>
            <div class="voice-notice">
              <p role="alert">
                {voice.venue.refusal() ??
                  t(voice.venue.failed() === 'load' ? 'voice_load_failed' : 'voice_action_failed')}
              </p>
              <IconButton label={t('refresh')} size="sm" onClick={() => void voice.venue.refresh()}>
                <span class="i-ph:arrow-clockwise" aria-hidden="true" />
              </IconButton>
            </div>
          </Show>
          <Show when={matches.voiceSelection()}>
            <div class="voice-notice voice-switch-choice">
              <p>{t('voice_switch_choice')}</p>
              <div class="voice-room-links">
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    matches.cancelVoiceSelection()
                    const id = matches.selected()?.session.sessionId
                    if (id) navigate(`/match/${encodeURIComponent(id)}`)
                  }}
                >
                  {t('voice_keep_call')}
                </Button>
                <Button variant="danger" size="sm" disabled={voice.leavePending()} onClick={() => void choose()}>
                  {t('voice_leave_open')}
                </Button>
              </div>
            </div>
          </Show>
        </>
      }
    />
  )
}
