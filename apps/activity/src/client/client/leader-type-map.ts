import type { getLeaders } from '@civup/game'

/** What the game's leader codes (LEADER_*) stand for. The app works it out once; the pace window gets it built in. */
export function leadersByType(leaders: typeof getLeaders, leaderType: (id: string) => string | null) {
  const byType = new Map<string, { id: string; name: string; portraitUrl?: string }>()
  const byId = new Map<string, string>()
  for (const version of ['live', 'beta'] as const) {
    for (const leader of leaders(version)) {
      const type = leaderType(leader.id)
      if (!type) continue
      byId.set(leader.id, type)
      if (!byType.has(type)) byType.set(type, { id: leader.id, name: leader.name, portraitUrl: leader.portraitUrl })
    }
  }
  return { byType, byId }
}

/** A readable form of a leader code that has no CivUp leader. */
export function readableLeaderType(type: string): string {
  return type
    .replace(/^LEADER_/, '')
    .split('_')
    .filter(Boolean)
    .map(word => word[0] + word.slice(1).toLowerCase())
    .join(' ')
}
