import type { DiscordSnapshot } from '../src/client/platform/native-voice'
import { fireEvent, render, screen, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { t } from '../src/client/client/i18n'
import { chooseLanguage } from '../src/client/client/preferences'
import { VoiceControls } from '../src/client/client/VoiceControls'
import { VoiceRooms } from '../src/client/client/VoiceRooms'
import { VoiceSettingsControls } from '../src/client/client/VoiceSettingsControls'
import { discordSnapshot } from './voice-fixtures'

beforeEach(() => chooseLanguage('en'))
const member = {
  memberId: 'member-opaque',
  playerId: 'other',
  displayName: 'Rye',
  avatarUrl: 'https://example.com/avatar.png',
  role: 'spectator' as const,
  selfMuted: null,
  selfDeafened: null,
  speaking: null,
  locallyMuted: false,
  volume: 75,
}
const unknown = { playerId: 'absent', displayName: 'Jun', avatarUrl: null, role: 'player' as const }
type RoomProps = Parameters<typeof VoiceRooms>[0]
function Rooms(props: {
  snapshot: DiscordSnapshot | null
  peer?: RoomProps['onPeer']
  remove?: RoomProps['onRemove']
  moderate?: boolean
  join?: RoomProps['onJoin']
}) {
  return (
    <VoiceRooms
      snapshot={props.snapshot}
      roomKeys={['all', 'team:0', 'team:1']}
      roster={[unknown]}
      pending={false}
      canJoin={!props.snapshot || props.snapshot.callStatus === 'disconnected'}
      canMove={props.snapshot?.callStatus === 'connected'}
      canModerate={() => props.moderate === true}
      onJoin={props.join ?? vi.fn()}
      onMove={vi.fn()}
      onPeer={props.peer ?? vi.fn()}
      onRemove={props.remove ?? vi.fn(async () => true)}
    />
  )
}

test('pre-join room choices work without native readiness and roster avatars never imply room membership', () => {
  const join = vi.fn()
  render(() => <Rooms snapshot={null} join={join} />)
  for (const name of ['All', 'Team 1', 'Team 2']) {
    const room = screen.getByRole('button', { name }).closest('li')!
    expect(within(room).queryByRole('button', { name: 'Jun' })).toBeNull()
  }
  expect(screen.getByRole('button', { name: 'Jun' }).getAttribute('aria-description')).toBe(t('voice_unknown'))
  fireEvent.click(screen.getByRole('button', { name: 'Team 2' }))
  expect(join).toHaveBeenCalledWith('team:1')
})

test('actual native participants stay separate from roster avatars and local controls live in their popover', () => {
  const snapshot = discordSnapshot({
    callStatus: 'connected',
    roomKey: 'all',
    rooms: [{ key: 'all', members: [member] }],
  })
  const peer = vi.fn()
  render(() => <Rooms snapshot={snapshot} peer={peer} />)
  const room = screen.getByRole('button', { name: 'All' }).closest('li')!
  expect(within(room).getByRole('button', { name: 'Rye' })).toBeTruthy()
  expect(within(room).queryByRole('button', { name: 'Jun' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Mute for me' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Rye' }))
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Mute for me' }))
  expect(peer).toHaveBeenCalledWith(member, { muted: true }, snapshot)
  const slider = screen.getByRole('slider', { name: 'Rye: Player volume' })
  fireEvent.input(slider, { target: { value: '120' } })
  expect(peer).toHaveBeenCalledTimes(1)
  fireEvent.change(slider, { target: { value: '120' } })
  expect(peer).toHaveBeenLastCalledWith(member, { volume: 120 }, snapshot)
})

test('Leave stays available during a pending join or move; mute and custom deafen show effective state', () => {
  const leave = vi.fn()
  render(() => (
    <VoiceControls
      canJoin={false}
      canLeave
      canMute
      canDeafen
      muted
      deafened
      onJoin={vi.fn()}
      onLeave={leave}
      onMute={vi.fn()}
      onDeafen={vi.fn()}
    />
  ))
  fireEvent.click(screen.getByRole('button', { name: 'Leave voice' }))
  expect(leave).toHaveBeenCalledOnce()
  expect(screen.getByRole('button', { name: 'Undeafen' }).getAttribute('aria-pressed')).toBe('true')
  expect(screen.getByRole('button', { name: 'Undeafen' }).querySelector('svg path[d="m3 3 18 18"]')).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Unmute microphone' }).getAttribute('aria-pressed')).toBe('true')
})

test('only a current observation of every room establishes a disconnected roster', () => {
  const initial = discordSnapshot({ rooms: [{ key: 'all', members: [] }] })
  const [snapshot, setSnapshot] = createSignal(initial)
  render(() => <Rooms snapshot={snapshot()} />)
  expect(screen.queryByRole('heading', { name: t('voice_disconnected_players') })).toBeNull()
  setSnapshot({
    ...initial,
    revision: 2,
    rooms: [
      { key: 'all', observed: true, members: [] },
      { key: 'team:0', observed: false, members: [] },
    ],
  })
  flush()
  expect(screen.queryByRole('heading', { name: t('voice_disconnected_players') })).toBeNull()
  setSnapshot({
    ...initial,
    revision: 3,
    rooms: ['all', 'team:0', 'team:1'].map(key => ({ key, observed: true, members: [] })),
  })
  flush()
  expect(screen.getByRole('heading', { name: t('voice_disconnected_players') })).toBeTruthy()
})

test('native settings submit selected devices and PTT bindings without resets on speaking updates', () => {
  const [snapshot, setSnapshot] = createSignal(discordSnapshot())
  const save = vi.fn()
  render(() => <VoiceSettingsControls snapshot={snapshot()} pending={false} onSave={save} />)
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Microphone' }), { key: 't' })
  flush()
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Microphone' }), { key: 'Enter' })
  fireEvent.input(screen.getByRole('slider', { name: 'Voice volume' }), { target: { value: '130' } })
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Microphone mode' }), { key: 'p' })
  flush()
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Microphone mode' }), { key: 'Enter' })
  flush()
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Push-to-talk key' }), { key: 'm' })
  flush()
  fireEvent.keyDown(screen.getByRole('combobox', { name: 'Push-to-talk key' }), { key: 'Enter' })
  setSnapshot(previous => ({ ...previous, revision: 2, pttActive: true }))
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Save settings' }))
  expect(save).toHaveBeenCalledWith(
    expect.objectContaining({ inputDeviceId: 'mic-one', outputVolume: 130, audioMode: 'ptt', pttKey: 5 }),
  )
  expect(screen.queryByRole('button', { name: /test.*microphone|microphone.*test/i })).toBeNull()
})

test('unsupported native device and PTT controls are omitted rather than offered as placeholders', () => {
  const snapshot = discordSnapshot({
    capabilities: {
      voice: true,
      devices: false,
      ptt: false,
      friends: false,
      presence: false,
      invites: false,
      microphoneTest: false,
    },
  })
  render(() => <VoiceSettingsControls snapshot={snapshot} pending={false} onSave={vi.fn()} />)
  expect(screen.queryByRole('combobox', { name: 'Microphone' })).toBeNull()
  expect(screen.queryByRole('combobox', { name: 'Microphone mode' })).toBeNull()
  expect(screen.getByRole('slider', { name: 'Microphone volume' })).toBeTruthy()
})

test('speaking updates preserve the focused member-volume control and removal cannot survive an owner change', () => {
  const initial = discordSnapshot({
    callStatus: 'connected',
    roomKey: 'all',
    rooms: [{ key: 'all', members: [{ ...member, selfMuted: false, selfDeafened: false, speaking: false }] }],
  })
  const [snapshot, setSnapshot] = createSignal(initial)
  const remove = vi.fn(async () => true)
  render(() => <Rooms snapshot={snapshot()} moderate remove={remove} />)
  fireEvent.click(screen.getByRole('button', { name: 'Rye' }))
  flush()
  const slider = screen.getByRole('slider', { name: 'Rye: Player volume' })
  slider.focus()
  for (const speaking of [true, false, null]) {
    setSnapshot(previous => ({
      ...initial,
      revision: previous.revision + 1,
      rooms: [{ key: 'all', members: [{ ...initial.rooms[0]!.members[0]!, speaking }] }],
    }))
    flush()
    expect(screen.getByRole('slider', { name: 'Rye: Player volume' })).toBe(slider)
    expect(document.activeElement).toBe(slider)
    expect(screen.getByRole('button', { name: 'Rye' }).getAttribute('aria-description')).toBe(
      speaking === true ? t('voice_speaking') : null,
    )
  }
  const form = screen.getByRole('dialog', { name: 'Rye' }).querySelector('form')!
  fireEvent.input(screen.getByLabelText('Reason'), { target: { value: 'Match voice moderation' } })
  setSnapshot(previous => ({ ...initial, ownerId: 'replacement-owner', revision: previous.revision + 1 }))
  flush()
  fireEvent.submit(form)
  expect(remove).not.toHaveBeenCalled()
  expect(screen.queryByRole('dialog', { name: 'Rye' })).toBeNull()
})
