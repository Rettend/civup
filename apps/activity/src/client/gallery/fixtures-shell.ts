// Synthetic data for the shell gallery: the floating match view and lobby cards. Every name here is invented.
import type { LobbyCardData } from '../client/LobbyCard'
import type { MatchBarState, MiniSeat } from '../client/match-bar'
import { getLeaders } from '@civup/game'

const hues = [12, 48, 96, 150, 196, 222, 262, 300, 330, 20, 176, 280]
function picture(seed: number) {
  const hue = hues[seed % hues.length]!
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 55% 58%)"/><stop offset="1" stop-color="hsl(${(hue + 40) % 360} 45% 32%)"/></linearGradient></defs><rect width="64" height="64" fill="url(#g)"/><circle cx="32" cy="25" r="11" fill="hsl(${hue} 30% 88%)" fill-opacity=".85"/><path d="M10 64c2-14 11-21 22-21s20 7 22 21z" fill="hsl(${hue} 30% 88%)" fill-opacity=".85"/></svg>`
  return `data:image/svg+xml,${encodeURIComponent(svg)}`
}

const names = ['Ana', 'Bob', 'Carol', 'Dan', 'Eve', 'Finn', 'Gus', 'Hana']
const people = names.map((name, index) => ({
  playerId: `shell-player-${index}`,
  name,
  avatarUrl: name === 'Dan' ? null : picture(index),
}))
const leaders = getLeaders('live').map(leader => leader.id)

interface SeatOptions {
  team?: number | null
  leader?: number
  preview?: boolean
  acting?: boolean
}
function seat(person: number | null, options: SeatOptions = {}): MiniSeat {
  const who = person === null ? null : people[person]!
  return {
    key: who ? `${who.playerId}:${person}` : `open:${Math.random()}`,
    playerId: who?.playerId ?? null,
    name: who?.name ?? null,
    avatarUrl: who?.avatarUrl ?? null,
    team: options.team ?? null,
    leaderId: options.leader === undefined ? null : leaders[options.leader]!,
    preview: options.preview ?? false,
    own: person === 0,
    acting: options.acting ?? false,
  }
}

const duo = (picks: [SeatOptions, SeatOptions, SeatOptions, SeatOptions]) => [
  seat(0, { team: 0, ...picks[0] }),
  seat(1, { team: 0, ...picks[1] }),
  seat(2, { team: 1, ...picks[2] }),
  seat(3, { team: 1, ...picks[3] }),
]

const base = { sessionId: 'shell-match', alerts: [] }

export interface MiniFixture {
  id: string
  name: string
  state: MatchBarState
  seats: MiniSeat[]
  collapsed?: boolean
}

export const MINI_FIXTURES: MiniFixture[] = [
  {
    id: 'lobby',
    name: 'Lobby',
    state: {
      ...base,
      tone: 'idle',
      phase: 'lobby',
      format: '2v2',
      playType: 'normal',
      label: 'lobby',
      count: 3,
      total: 4,
      action: { kind: 'open', label: 'open_match' },
    },
    seats: [seat(0, { team: 0 }), seat(1, { team: 0 }), seat(2, { team: 1 }), seat(null, { team: 1 })],
  },
  {
    id: 'your-bans',
    name: 'Your bans',
    state: {
      ...base,
      tone: 'ban',
      phase: 'draft',
      label: 'your_bans',
      seconds: 24,
      action: { kind: 'choose', label: 'choose_bans' },
    },
    seats: [0, 1, 2, 3, 4, 5].map(index => seat(index, { acting: index !== 2 && index !== 4 })),
  },
  {
    id: 'your-pick',
    name: 'Your pick',
    state: {
      ...base,
      tone: 'urgent',
      phase: 'draft',
      label: 'your_pick',
      seconds: 42,
      action: { kind: 'choose', label: 'choose_leader' },
    },
    seats: duo([{ acting: true }, { leader: 7, preview: true, acting: true }, { leader: 12 }, { acting: true }]),
  },
  {
    id: 'picking',
    name: 'Someone else picking',
    state: {
      ...base,
      tone: 'idle',
      phase: 'draft',
      label: 'picking',
      actor: { name: 'Eve' },
      seconds: 51,
      action: { kind: 'open', label: 'open_match' },
    },
    seats: [
      seat(0, { leader: 3 }),
      seat(1, { leader: 18 }),
      seat(2, { leader: 25 }),
      seat(3, { leader: 31 }),
      seat(4, { acting: true }),
      seat(5),
      seat(6),
      seat(7),
    ],
  },
  {
    id: 'game-lobby',
    name: 'Game lobby ready',
    state: {
      ...base,
      tone: 'idle',
      phase: 'game',
      label: 'game_lobby',
      action: { kind: 'join', label: 'join_game' },
    },
    seats: duo([{ leader: 9 }, { leader: 7 }, { leader: 12 }, { leader: 40 }]),
  },
  {
    id: 'result',
    name: 'Result reported',
    state: {
      ...base,
      tone: 'idle',
      phase: 'result',
      label: 'result_reported',
      action: { kind: 'result', label: 'results' },
      dismissible: true,
    },
    seats: duo([{ leader: 9 }, { leader: 7 }, { leader: 12 }, { leader: 40 }]),
  },
  {
    id: 'reconnecting',
    name: 'Reconnecting',
    state: {
      ...base,
      tone: 'idle',
      phase: 'draft',
      label: 'reconnecting',
      action: { kind: 'reconnect', label: 'retry' },
      alerts: ['reconnecting'],
    },
    seats: duo([{ leader: 9 }, {}, { leader: 12 }, {}]),
  },
  {
    id: 'collapsed',
    name: 'Collapsed',
    collapsed: true,
    state: {
      ...base,
      tone: 'urgent',
      phase: 'draft',
      label: 'your_pick',
      seconds: 42,
      action: { kind: 'choose', label: 'choose_leader' },
    },
    seats: [],
  },
]

function lobby(
  mode: LobbyCardData['mode'],
  status: LobbyCardData['status'],
  hostName: string,
  seed: number,
  filled?: number,
  role: LobbyCardData['role'] = null,
): LobbyCardData {
  const size = mode === 'ffa' ? 8 : Number(mode[0]) * 2
  const count = filled ?? size
  return {
    sessionId: `shell-${seed}`,
    mode,
    status,
    hostName,
    role,
    targetSize: size,
    participantCount: count,
    redDeath: false,
    playType: seed % 3 ? 'ranked' : 'normal',
    seats: Array.from({ length: size }, (_, index) => ({
      key: `${seed}-${index}`,
      filled: index < count,
      name: index >= count ? null : index === 0 ? hostName : names[index % names.length]!,
      avatarUrl: index < count ? picture(index + seed) : null,
      team: mode === 'ffa' ? null : Math.floor(index / (size / 2)),
      own: role !== null && index === (role === 'host' ? 0 : 1),
    })),
  }
}

export const LOBBY_FIXTURES: LobbyCardData[] = [
  lobby('2v2', 'open', 'Ana', 0, 3, 'host'),
  lobby('4v4', 'open', 'Rookery', 1, 5),
  lobby('1v1', 'open', 'juniper', 2, 1),
  lobby('3v3', 'drafting', 'MisoSoup', 3, 6, 'joined'),
  lobby('6v6', 'completed', 'Sable', 4),
  lobby('ffa', 'completed', 'RiverStone', 5),
  lobby('2v2', 'completed', 'Kite', 6),
  lobby('1v1', 'completed', 'Lumi', 7),
  lobby('5v5', 'completed', 'Vesper', 8),
  lobby('4v4', 'completed', 'PolarFox', 9),
  lobby('3v3', 'completed', 'Mara', 10),
  lobby('ffa', 'completed', 'Cobalt', 11),
]
