import type { GameCaptureSlot } from '@civup/session/game-archive'
import { draftLeaderType } from '@civup/civ6-mod'

interface Participant {
  player_id: string
  team: number | null
  civ_id: string | null
}

export function mapSaveSlots(participants: Participant[], slots: unknown): GameCaptureSlot[] | null {
  if (!Array.isArray(slots) || slots.length < 2 || slots.length > 12 || slots.length !== participants.length)
    return null
  const byLeader = new Map<string, Participant>()
  for (const player of participants) {
    const leader = player.civ_id && draftLeaderType(player.civ_id)
    if (!leader || byLeader.has(leader)) return null
    byLeader.set(leader, player)
  }
  const seen = new Set<number>()
  const mapping: GameCaptureSlot[] = []
  for (const item of slots) {
    const slot = item?.slot
    const player = typeof item?.leader === 'string' ? byLeader.get(item.leader) : null
    if (!player || !Number.isSafeInteger(slot) || slot < 0 || slot > 61 || seen.has(slot)) return null
    byLeader.delete(item.leader)
    seen.add(slot)
    mapping.push({ slot, playerId: player.player_id, team: player.team })
  }
  return mapping.sort((a, b) => a.slot - b.slot)
}
