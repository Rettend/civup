import type { PublicMatch } from '../client/public-data'
import { createMatchVote } from '../client/match-votes'

/** `?vote=none|one|both`: an open vote with nothing, the first team or every team picked. `closed` has every pick. */
export function fixtureVote(match: PublicMatch, viewerId: string, state: unknown) {
  if (state !== 'none' && state !== 'one' && state !== 'both' && state !== 'closed') return null
  const own = match.participants.find(player => player.playerId === viewerId)?.team
  if (own == null) return null
  const gameMode = match.participants.length === 4 ? '2v2' : match.gameMode
  const teams = [...new Set(match.participants.map(player => player.team!))]
    .filter(team => gameMode !== '2v2' || team !== own)
    .sort((a, b) => Number(b === own) - Number(a === own))
  const picks = teams.map((team, index) => {
    const player = match.participants.filter(row => row.team === team && row.playerId !== viewerId)[1 - index]
    const picked = state === 'both' || state === 'closed' || (state === 'one' && index === 0)
    return [team, picked ? player!.playerId : null]
  })
  const votes = { open: state !== 'closed', picks: Object.fromEntries(picks) }
  return createMatchVote({ ...match, gameMode }, viewerId, Promise.resolve(votes))
}
