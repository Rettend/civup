import type { DiscordSnapshot } from '../src/client/platform/native-voice'
import type { VoiceSessionView } from '@civup/session'

export function voiceViewForPath(path: string): VoiceSessionView | null {
  const match = /^\/api\/sessions\/([^/]+)\/voice$/.exec(path)
  return match
    ? {
        sessionId: decodeURIComponent(match[1]!),
        revision: 0,
        phase: 'open',
        venue: { kind: 'disabled' },
        roomKeys: ['all'],
        canManage: false,
        canJoin: true,
        removed: false,
        cleanupPending: false,
        placement: null,
      }
    : null
}

export function discordSnapshot(overrides: Partial<DiscordSnapshot> = {}): DiscordSnapshot {
  return {
    ownerId: 'owner-one',
    voiceIntentTicket: 'intent-one',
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
    accountId: 'account-one',
    playerId: 'player-one',
    sessionId: 'match-one',
    callStatus: 'disconnected',
    roomKey: null,
    selfMuted: false,
    selfDeafened: false,
    pttActive: false,
    inputDetected: null,
    rooms: [],
    disconnected: [],
    inputDevices: [{ id: 'mic-one', name: 'Test microphone' }],
    outputDevices: [{ id: 'out-one', name: 'Test headphones' }],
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
export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}
