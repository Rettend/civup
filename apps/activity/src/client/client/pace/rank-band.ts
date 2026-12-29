import type { RankBand } from './types'
import { createMemo } from 'solid-js'
import { useScouting } from '../scouting'
import { rankBand } from './benchmarks'

/** The rank facts the client already holds for the player: the lobby seat at match start and the scouting card. */
export interface OwnRankSources {
  /** The player's lobby entry, which records the mode's rank and the overall role at match start. */
  lobbyEntry?: {
    balanceRating?: { modeRank?: { tier: string } | null } | null
    rankedRole?: { tier: string } | null
  } | null
  /** The player's scouting card for the match's ladder. */
  modeRank?: { tier: string | null } | null
}

/** The player's rank band for the match's mode, falling back to their overall role, else null. */
export function ownRankBand(sources: OwnRankSources): RankBand | null {
  return (
    rankBand(sources.lobbyEntry?.balanceRating?.modeRank?.tier) ??
    rankBand(sources.modeRank?.tier) ??
    rankBand(sources.lobbyEntry?.rankedRole?.tier) ??
    null
  )
}
/**
 * The player's own rank band in a match, inside the match's scouting provider. The first band found is kept, so a rank
 * change during the game doesn't move the comparison.
 */
export function useOwnRankBand(
  playerId: () => string | null,
  lobbyEntry: () => OwnRankSources['lobbyEntry'] = () => null,
): () => RankBand | null {
  const scouting = useScouting()
  let kept: RankBand | null = null
  const band = createMemo(() => {
    const id = playerId()
    if (!id) return null
    kept ??= ownRankBand({ lobbyEntry: lobbyEntry(), modeRank: scouting?.card(id)?.rank ?? null })
    return kept
  })
  return band
}
