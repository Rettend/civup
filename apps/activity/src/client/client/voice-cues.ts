import type { VoiceRoomKey } from '@civup/session'

interface CueMember {
  playerId: string
  role: 'player' | 'spectator'
  assignedTeam: number | null
}
export interface VoiceCueFrame {
  owner: string
  sessionId: string | null
  playerId: string
  connected: boolean
  joined: boolean
  room: VoiceRoomKey | null
  members: readonly CueMember[]
}
export type VoiceCue = 'voice_join' | 'opponent_join'

/** Feed actual call transitions only. Admission/roster snapshots are never arrivals. */
export function createVoiceCueTracker() {
  let previous: VoiceCueFrame | null = null
  return {
    reset: () => {
      previous = null
    },
    accept(frame: VoiceCueFrame): VoiceCue | null {
      const old = previous
      previous = { ...frame, members: frame.members.map(member => ({ ...member })) }
      if (!old || old.owner !== frame.owner || old.sessionId !== frame.sessionId) return null
      // Only the local call transition gets a cue; its seeded room does not play a chorus.
      if (!old.connected && frame.connected) return 'voice_join'
      if (old.connected && !frame.connected && !frame.joined) return 'voice_join'
      if (!old.connected || !frame.connected || old.room !== frame.room) return null
      const seen = new Set(old.members.map(member => member.playerId))
      const arrivals = frame.members.filter(member => member.playerId !== frame.playerId && !seen.has(member.playerId))
      if (!arrivals.length) return null
      const me = frame.members.find(member => member.playerId === frame.playerId)
      return me?.role === 'player' &&
        me.assignedTeam !== null &&
        arrivals.some(
          member => member.role === 'player' && member.assignedTeam !== null && member.assignedTeam !== me.assignedTeam,
        )
        ? 'opponent_join'
        : 'voice_join'
    },
  }
}
