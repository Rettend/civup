import type { MatchStateSnapshot } from '../stores/connection-store'

export function teamIndexToken(team: number): string {
  return String.fromCharCode(65 + team)
}

export interface ResultChoice {
  token: string
  playerIds: string[]
  placement: number | null
}
export function resultChoices(snapshot: MatchStateSnapshot): ResultChoice[] {
  if (snapshot.match.gameMode === 'ffa') {
    return snapshot.participants.map(player => ({
      token: player.playerId,
      playerIds: [player.playerId],
      placement: player.placement,
    }))
  }
  const teams = new Map<number, ResultChoice>()
  for (const player of snapshot.participants) {
    if (player.team == null) return []
    const group = teams.get(player.team) ?? {
      token: teamIndexToken(player.team),
      playerIds: [],
      placement: player.placement,
    }
    group.playerIds.push(player.playerId)
    teams.set(player.team, group)
  }
  return [...teams.entries()].sort(([left], [right]) => left - right).map(([, group]) => group)
}

export function serializeResultChoices(snapshot: MatchStateSnapshot, order: readonly string[]): string | null {
  const choices = resultChoices(snapshot)
  const known = new Set(choices.map(choice => choice.token))
  if (!order.length || order.some(token => !known.has(token)) || new Set(order).size !== order.length) return null
  if (snapshot.match.gameMode !== 'ffa' && choices.length === 2) return order[0]!
  return order.length === choices.length ? order.join('\n') : null
}

export function playerIdFromProfile(value: string): string | null {
  const raw = value.trim()
  if (/^[\w-]{1,128}$/.test(raw)) return raw
  try {
    const url = new URL(raw, 'https://profile.invalid')
    const match = /^\/p\/([^/]+)\/?$/.exec(url.pathname)
    const id = match?.[1] ? decodeURIComponent(match[1]) : ''
    return /^https?:$/.test(url.protocol) && /^[\w-]{1,128}$/.test(id) ? id : null
  } catch {
    return null
  }
}
