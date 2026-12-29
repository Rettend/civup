import type { DiscordMember, DiscordSnapshot } from '../src/client/platform/native-voice'
import { screen } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { isVoiceSpeaking } from '../src/client/client/voice-speaking'
import { createActiveDraftState, createLobbySnapshot, renderUi } from './ui-fixtures'
import { resetUiMocks, uiMockState } from './ui-mocks'
import { discordSnapshot } from './voice-fixtures'

const voice = vi.hoisted(() => ({ owned: (): DiscordSnapshot | null => null }))
vi.mock('../src/client/client/VoiceProvider', () => ({ useVoice: () => voice }))
const { PlayerSlot } = await import('../src/client/components/draft/PlayerSlot')
const { DraftSetupPage } = await import('../src/client/pages/draft-setup')

function member(speaking: boolean | null): DiscordMember {
  return {
    playerId: 'host-1',
    memberId: 'member-one',
    displayName: 'Host Player',
    avatarUrl: null,
    role: 'player',
    selfMuted: false,
    selfDeafened: false,
    speaking,
    locallyMuted: false,
    volume: 100,
  }
}
function connected(speaking: boolean | null, sessionId = 'match-1') {
  return discordSnapshot({
    playerId: 'host-1',
    sessionId,
    callStatus: 'connected',
    roomKey: 'all',
    rooms: [{ key: 'all', members: [member(speaking)] }],
  })
}

beforeEach(() => {
  resetUiMocks()
  voice.owned = () => null
})

test('speaking requires current call, room, match and SDK activity, not input detection or PTT', () => {
  const initial = connected(true)
  const speaking = (snapshot: DiscordSnapshot | null) => isVoiceSpeaking(snapshot, 'host-1', 'match-1')
  expect(speaking(initial)).toBe(true)
  for (const change of [
    { available: false },
    { selfMuted: true },
    { selfDeafened: true },
    { callStatus: 'disconnected' as const },
    { callStatus: 'moving' as const },
    { status: 'connecting' as const },
    { sessionId: 'other-match' },
    { roomKey: 'team:0' },
    { roomKey: null },
    { rooms: [] },
    { capabilities: { ...initial.capabilities, voice: false } },
  ])
    expect(speaking({ ...initial, ...change })).toBe(false)
  expect(speaking(null)).toBe(false)
  for (const state of [null, false])
    expect(speaking({ ...connected(state), inputDetected: true, pttActive: true })).toBe(false)
  const remote = { ...initial, playerId: 'other-player' }
  expect(speaking(remote)).toBe(true)
  for (const change of [{ selfMuted: true }, { selfDeafened: true }])
    expect(speaking({ ...remote, rooms: [{ key: 'all', members: [{ ...member(true), ...change }] }] })).toBe(false)
})

test.each(['lobby', 'draft', 'map vote'] as const)(
  'existing %s player identity updates without replacing its name or avatar',
  view => {
    const sessionId = view === 'lobby' ? 'lobby-1' : 'match-1'
    const initial = connected(null, sessionId)
    const [snapshot, setSnapshot] = createSignal<DiscordSnapshot | null>(initial)
    voice.owned = snapshot
    const draft = createActiveDraftState()
    draft.seats[0]!.avatarUrl = 'https://example.com/avatar.png'
    uiMockState.draftState = draft
    if (view === 'map vote') uiMockState.mapVotePhase = 'voting'
    const lobby = createLobbySnapshot()
    lobby.entries[0]!.avatarUrl = 'https://example.com/avatar.png'
    renderUi(() => (view === 'lobby' ? <DraftSetupPage lobby={lobby} /> : <PlayerSlot seatIndex={0} />))
    const names = screen.getAllByText('Host Player')
    const identities = names.map(name => name.closest('.voice-speaking-identity')!).filter(Boolean)
    const avatars = identities.map(identity => identity.querySelector('img'))
    const classes = identities.map(identity => identity.className)
    expect(identities.length).toBeGreaterThan(0)
    expect(avatars.every(Boolean)).toBe(true)
    for (const state of [null, false, true, false]) {
      setSnapshot({ ...connected(state, sessionId), inputDetected: true, pttActive: true })
      flush()
      screen.getAllByText('Host Player').forEach((name, i) => expect(name).toBe(names[i]))
      identities.forEach((identity, i) => {
        expect(identity.getAttribute('data-speaking')).toBe(state === true ? 'true' : null)
        expect(identity.querySelector('img')).toBe(avatars[i])
        expect(identity.className).toBe(classes[i])
      })
    }
    setSnapshot(connected(true, sessionId))
    flush()
    for (const identity of identities) expect(identity.getAttribute('data-speaking')).toBe('true')
    // Owned state disappears when the native owner no longer matches the account.
    setSnapshot(null)
    flush()
    for (const identity of identities) expect(identity.hasAttribute('data-speaking')).toBe(false)
    setSnapshot(connected(true, 'another-match'))
    flush()
    for (const identity of identities) expect(identity.hasAttribute('data-speaking')).toBe(false)
  },
)
