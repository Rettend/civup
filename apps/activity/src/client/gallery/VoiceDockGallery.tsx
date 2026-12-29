import type { DiscordMember, DiscordRosterMember, DiscordSnapshot } from '../platform/native-voice'
import type { MessageKey } from '../client/i18n'
import type { VoiceRoomKey } from '@civup/session'
import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import { t } from '../client/i18n'
import { isVoiceSpeaking } from '../client/voice-speaking'
import { VoiceControls, VoiceSettingsButton } from '../client/VoiceControls'
import { VoiceDockView } from '../client/VoiceDockView'
import { VoiceRooms } from '../client/VoiceRooms'
import { voiceRoomName } from '../client/VoiceVenue'

// Synthetic people and pictures only; nothing here comes from a real account.
const hues = [12, 48, 96, 150, 196, 222, 262, 300, 330, 20, 176, 280]
function picture(seed: number) {
  const hue = hues[seed % hues.length]!
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 55% 58%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360} 45% 32%)"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="25" r="11" fill="hsl(${hue} 30% 88%)" fill-opacity=".85"/><path d="M10 64c2-14 11-21 22-21s20 7 22 21z" fill="hsl(${hue} 30% 88%)" fill-opacity=".85"/></svg>`
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

let next = 0
function person(displayName: string, options: { picture?: boolean; spectator?: boolean } = {}): DiscordRosterMember {
  const seed = next++
  return {
    playerId: `gallery-player-${seed}`,
    displayName,
    avatarUrl: options.picture === false ? null : picture(seed),
    role: options.spectator ? 'spectator' : 'player',
  }
}
function inVoice(
  member: DiscordRosterMember,
  state: { speaking?: boolean; muted?: boolean; deafened?: boolean } = {},
): DiscordMember {
  return {
    ...member,
    memberId: `gallery-member-${member.playerId}`,
    selfMuted: state.muted === true || state.deafened === true,
    selfDeafened: state.deafened === true,
    speaking: state.speaking === true,
    locallyMuted: false,
    volume: 100,
  }
}

const me = person('Ana')
const bob = person('Bob')
const chen = person('李明')
const alexei = person('Алексей')
const minjun = person('김민준', { picture: false })
const sakura = person('さくら')
const omar = person('Omar')
const long = person('Maximilian von Hohenzollern-Sigmaringen')
const ines = person('Inês')
const zoe = person('Zoë', { picture: false })
const rafa = person('Rafa')
const lea = person('Léa')
const watcher = person('Kit', { spectator: true })
const absentOne = person('Jun')
const absentTwo = person('Mila', { picture: false })

function snapshot(overrides: Partial<DiscordSnapshot> = {}): DiscordSnapshot {
  return {
    ownerId: 'gallery-owner',
    voiceIntentTicket: 'gallery-intent',
    revision: 1,
    available: true,
    unavailableReason: null,
    capabilities: {
      voice: true,
      devices: true,
      ptt: true,
      friends: true,
      presence: true,
      invites: true,
      microphoneTest: false,
    },
    status: 'ready',
    accountId: 'gallery-account',
    playerId: me.playerId,
    sessionId: 'gallery-match',
    callStatus: 'disconnected',
    roomKey: null,
    selfMuted: false,
    selfDeafened: false,
    pttActive: false,
    inputDetected: null,
    rooms: [],
    disconnected: [],
    inputDevices: [],
    outputDevices: [],
    settings: {
      inputDeviceId: null,
      outputDeviceId: null,
      inputVolume: 100,
      outputVolume: 100,
      noiseSuppression: true,
      echoCancellation: true,
      automaticGainControl: true,
      audioMode: 'vad',
      pttKey: 86,
      pttReleaseDelay: 0,
      vadAutomatic: true,
      vadThreshold: -60,
    },
    friends: [],
    invites: [],
    errorCode: null,
    ...overrides,
  }
}

const teamRooms = (members: Partial<Record<VoiceRoomKey, DiscordMember[]>>) =>
  (['all', 'team:0', 'team:1'] as const).map(key => ({ key, observed: true, members: members[key] ?? [] }))

interface VoiceDockFixture {
  id: string
  name: string
  /** No selected match and no call. */
  single?: boolean
  snapshot: DiscordSnapshot | null
  roster: DiscordRosterMember[]
  expanded?: boolean
  canJoin?: boolean
  error?: MessageKey
}

const roster = [me, bob, chen, alexei, sakura, omar, absentOne, absentTwo]
const others = teamRooms({ 'all': [inVoice(bob), inVoice(chen)], 'team:1': [inVoice(alexei), inVoice(sakura)] })
const connectedRooms = teamRooms({
  'all': [inVoice(omar), inVoice(watcher)],
  'team:0': [
    inVoice(me),
    inVoice(bob, { speaking: true }),
    inVoice(chen, { muted: true }),
    inVoice(alexei, { deafened: true }),
  ],
  'team:1': [inVoice(sakura, { speaking: true }), inVoice(minjun), inVoice(long, { muted: true })],
})
const crowd = [me, bob, chen, alexei, minjun, sakura, omar, long, ines, zoe, rafa, lea]

export const voiceDockFixtures: VoiceDockFixture[] = [
  { id: 'idle', name: 'No match', single: true, snapshot: null, roster: [] },
  { id: 'ready', name: 'Match, not in voice', snapshot: snapshot({ rooms: teamRooms({}) }), roster, canJoin: true },
  {
    id: 'others',
    name: 'Others already in voice',
    snapshot: snapshot({ rooms: others }),
    roster,
    canJoin: true,
  },
  {
    id: 'others-rooms',
    name: 'Rooms before joining',
    snapshot: snapshot({ rooms: others }),
    roster,
    canJoin: true,
    expanded: true,
  },
  {
    id: 'connected',
    name: 'Connected',
    snapshot: snapshot({ callStatus: 'connected', roomKey: 'team:0', rooms: connectedRooms }),
    roster,
  },
  {
    id: 'connected-muted',
    name: 'Muted and deafened',
    snapshot: snapshot({
      callStatus: 'connected',
      roomKey: 'team:0',
      selfMuted: true,
      selfDeafened: true,
      rooms: connectedRooms.map(room => ({
        ...room,
        members: room.members.map(member =>
          member.playerId === me.playerId ? inVoice(me, { deafened: true }) : member,
        ),
      })),
    }),
    roster,
  },
  {
    id: 'rooms',
    name: 'Rooms',
    snapshot: snapshot({ callStatus: 'connected', roomKey: 'team:0', rooms: connectedRooms }),
    roster: [...roster, minjun, long],
    expanded: true,
  },
  {
    id: 'crowded',
    name: 'Many people, long names',
    snapshot: snapshot({
      callStatus: 'connected',
      roomKey: 'all',
      rooms: teamRooms({
        'all': crowd.map((member, index) =>
          inVoice(member, { speaking: index === 2 || index === 7, muted: index === 4, deafened: index === 9 }),
        ),
        'team:1': [inVoice(watcher)],
      }),
    }),
    roster: crowd,
    expanded: true,
  },
  {
    id: 'error',
    name: 'Could not connect',
    snapshot: snapshot({ status: 'error', rooms: teamRooms({}) }),
    roster,
    canJoin: true,
    error: 'voice_connection_failed',
  },
]

function FixtureDock(props: { fixture: VoiceDockFixture }) {
  const fixture = untrack(() => props.fixture)
  const [expanded, setExpanded] = createSignal(fixture.expanded === true)
  const [value, setValue] = createSignal(fixture.snapshot)
  const connected = () => value()?.callStatus === 'connected'
  const roomKey = () => (connected() ? (value()!.roomKey as VoiceRoomKey) : null)
  const members = createMemo(() => {
    const current = value()
    if (!current) return []
    if (connected()) return current.rooms.find(room => room.key === roomKey())?.members ?? []
    return [...new Map(current.rooms.flatMap(room => room.members).map(member => [member.playerId, member])).values()]
  })
  const update = (change: Partial<DiscordSnapshot>) =>
    setValue(previous => (previous ? { ...previous, ...change, revision: previous.revision + 1 } : previous))
  const move = (key: VoiceRoomKey) =>
    setValue(previous => {
      if (!previous) return previous
      const self = previous.rooms.flatMap(room => room.members).find(member => member.playerId === me.playerId)
      const rooms = previous.rooms.map(room => ({
        ...room,
        members: [
          ...room.members.filter(member => member.playerId !== me.playerId),
          ...(room.key === key ? [self ?? inVoice(me)] : []),
        ],
      }))
      return { ...previous, callStatus: 'connected', roomKey: key, rooms, revision: previous.revision + 1 }
    })
  return (
    <VoiceDockView
      single={props.fixture.single === true}
      label={props.fixture.single ? `${t('settings')}: ${t('voice')}` : t('voice_prepare')}
      icon={connected() ? 'speaker' : 'headphones'}
      roomName={roomKey() ? voiceRoomName(roomKey()!) : null}
      members={members()}
      speaking={id => isVoiceSpeaking(value(), id, value()?.sessionId)}
      canExpand={!props.fixture.single}
      expanded={expanded()}
      onToggle={() => setExpanded(open => !open)}
      rooms={
        <VoiceRooms
          snapshot={value()}
          roomKeys={['all', 'team:0', 'team:1']}
          roster={props.fixture.roster}
          pending={false}
          canJoin={props.fixture.canJoin === true}
          canMove={connected()}
          canModerate={() => true}
          onJoin={move}
          onMove={move}
          onPeer={() => {}}
          onRemove={() => Promise.resolve(true)}
        />
      }
      controls={
        <div class="voice-dock-controls" role="group" aria-label={t('voice')}>
          <VoiceControls
            canJoin={props.fixture.canJoin === true}
            canLeave={connected()}
            canMute={connected()}
            canDeafen={connected()}
            muted={connected() ? value()!.selfMuted : null}
            deafened={connected() ? value()!.selfDeafened : null}
            speaking={false}
            onJoin={() => move('all')}
            onLeave={() =>
              update({
                callStatus: 'disconnected',
                roomKey: null,
                rooms: value()!.rooms.map(room => ({
                  key: room.key,
                  observed: room.observed,
                  members: room.members.filter(member => member.playerId !== me.playerId),
                })),
              })
            }
            onMute={() => update({ selfMuted: !value()!.selfMuted })}
            onDeafen={() => update({ selfDeafened: !value()!.selfDeafened })}
          />
          <VoiceSettingsButton onClick={() => {}} />
        </div>
      }
      notices={
        <Show when={props.fixture.error}>
          <div class="voice-connection">
            <p role="alert">{t(props.fixture.error!)}</p>
          </div>
        </Show>
      }
    />
  )
}

/** Every dock state on one page, placed where the shell places the dock. Not part of production builds. */
export function VoiceDockGallery() {
  const initial = new URLSearchParams(window.location.search).get('state')
  const [selected, setSelected] = createSignal(
    voiceDockFixtures.find(fixture => fixture.id === initial)?.id ?? voiceDockFixtures[0]!.id,
  )
  const fixture = () => voiceDockFixtures.find(value => value.id === selected())!
  return (
    <div class="client-shell voice-gallery">
      <header class="client-titlebar" />
      <nav class="voice-gallery-rail" aria-hidden="true">
        <For each={['i-ph:house', 'i-ph:rocket-launch', 'i-ph:user-circle', 'i-ph:squares-four', 'i-ph:ranking']}>
          {icon => <span class={icon} />}
        </For>
      </nav>
      <main class="client-workspace">
        <div class="voice-gallery-page">
          <div class="voice-gallery-picker" role="group" aria-label="Dock state">
            <For each={voiceDockFixtures}>
              {value => (
                <button
                  type="button"
                  aria-pressed={selected() === value.id ? 'true' : 'false'}
                  onClick={() => setSelected(value.id)}
                >
                  {value.name}
                </button>
              )}
            </For>
          </div>
          <For each={[0, 1, 2, 3, 4, 5]}>{() => <div class="voice-gallery-row" />}</For>
        </div>
      </main>
      <Show when={fixture()} keyed>
        {value => <FixtureDock fixture={value} />}
      </Show>
      <style>{galleryStyles}</style>
    </div>
  )
}

const galleryStyles = `
.voice-gallery-rail { display: flex; flex-direction: column; align-items: center; gap: 26px; padding-top: 22px; color: var(--fg-subtle); font-size: 20px; }
.voice-gallery-page { max-width: 1200px; margin: 0 auto; padding: 24px; display: grid; gap: 12px; }
.voice-gallery-picker { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 12px; }
.voice-gallery-picker button { padding: 6px 10px; border: 1px solid var(--border-subtle); border-radius: 6px; color: var(--fg-muted); font-size: 12px; }
.voice-gallery-picker button[aria-pressed='true'] { color: var(--fg); border-color: var(--border-hover); background: var(--bg-elevated); }
.voice-gallery-row { height: 88px; border: 1px solid var(--border-subtle); border-radius: 8px; background: var(--bg); }
`
