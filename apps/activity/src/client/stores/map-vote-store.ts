import type { MapScriptId, MapVotePick, MapVoteSelection, RevealedMapVoteSeatBallot } from '@civup/game'
import { action, createMemo, createOptimistic } from 'solid-js'
import {
  isMapVoteSelectionConfirmable,
  MAP_VOTE_REVEAL_DURATION_SECONDS,
  MAP_VOTE_VOTING_DURATION_SECONDS,
  MAX_MAP_VOTE_MAP_PICKS,
  normalizeMapVoteSelection,
} from '@civup/game'
import { requestMapVoteSelection, sendMapVoteConfirm } from './connection-store'
import { currentMode, draftStore } from './draft-store'

export type MapVotePhase = 'idle' | 'voting' | 'reveal' | 'done'

export { MAP_VOTE_REVEAL_DURATION_SECONDS, MAP_VOTE_VOTING_DURATION_SECONDS }

export const mapVoteEnabled = () => draftStore.mapVote.enabled
export const mapVotePhase = () => draftStore.mapVote.phase
// Keep the action independent of incoming snapshots so teammate updates can render while we wait.
const [optimisticSelection, setOptimisticSelection] = createOptimistic<MapVoteSelection | null>(null)
const mapVoteSelection = () => optimisticSelection() ?? draftStore.mapVote.selection
const previewSelection = action(function* (selection: MapVoteSelection, reply: Promise<void>) {
  setOptimisticSelection(selection)
  yield reply
})

export function sendMapVoteSelection(selection: MapVoteSelection) {
  const reply = requestMapVoteSelection(selection)
  if (!reply) return false
  void previewSelection(selection, reply)
  return true
}

export const mapVotePicks = () => normalizeMapVoteSelection(mapVoteSelection(), currentMode()).maps
export const mapVoteSelectedMaps = () => mapVotePicks().map(pick => pick.map)
export const mapVoteSelectedMapCount = () => mapVoteSelectedMaps().length
export const mapVoteHasConfirmed = () => draftStore.mapVote.hasConfirmed
export const mapVoteConfirmedSeatIndices = () => draftStore.mapVote.confirmedSeatIndices ?? []
export const mapVoteSeatVotes = () => draftStore.mapVote.revealedVotes ?? []
export const mapVoteWinningType = () => draftStore.mapVote.result?.mapType ?? null
export const mapVoteWinningScript = () => draftStore.mapVote.result?.mapScript ?? null
export const mapVoteWinningTypeCandidate = () => draftStore.mapVote.result?.mapTypeWinner ?? null
export const mapVoteWinningScriptCandidate = () => draftStore.mapVote.result?.mapScriptWinner ?? null
export const mapVoteVotingEndsAt = () => (mapVotePhase() === 'voting' ? draftStore.mapVote.endsAt : null)
export const mapVoteRevealEndsAt = () => (mapVotePhase() === 'reveal' ? draftStore.mapVote.endsAt : null)

export const isMapVotePhase = createMemo(() => mapVotePhase() === 'voting' || mapVotePhase() === 'reveal', {
  lazy: true,
})

interface MapVoteSelectionUpdate {
  selection: MapVoteSelection
  changed: boolean
  readyToConfirm: boolean
}

interface MapVoteSelectionResult {
  changed: boolean
  readyToConfirm: boolean
}

function buildMapVoteSelectionUpdate(partial: { maps?: MapVotePick[] | null }): MapVoteSelectionUpdate | null {
  if (draftStore.mapVote.phase !== 'voting' || draftStore.mapVote.hasConfirmed || draftStore.seatIndex == null)
    return null

  const currentSelection = normalizeMapVoteSelection(mapVoteSelection(), currentMode())
  const nextSelection = normalizeMapVoteSelection(
    {
      maps: partial.maps ?? currentSelection.maps,
    },
    currentMode(),
  )

  return {
    selection: nextSelection,
    changed:
      currentSelection.maps.length !== nextSelection.maps.length ||
      currentSelection.maps.some(
        (pick, i) => pick.map !== nextSelection.maps[i]?.map || pick.position !== nextSelection.maps[i]?.position,
      ),
    readyToConfirm: isMapVoteSelectionConfirmable(nextSelection),
  }
}

function toggleRankedChoice(current: MapVotePick[], map: MapScriptId, max: number): MapVotePick[] {
  if (current.some(pick => pick.map === map)) return current.filter(pick => pick.map !== map)
  if (current.length >= max) return current
  return [...current, { map, position: 'standard' }]
}

export const mapVoteReadyToConfirm = createMemo(
  () => {
    return mapVotePhase() === 'voting' && isMapVoteSelectionConfirmable(mapVoteSelection()) && !mapVoteHasConfirmed()
  },
  { lazy: true },
)

export function getSeatMapVote(seatIndex: number): RevealedMapVoteSeatBallot | null {
  return mapVoteSeatVotes().find(vote => vote.seatIndex === seatIndex) ?? null
}

export function isSeatMapVoteConfirmed(seatIndex: number): boolean {
  return mapVoteConfirmedSeatIndices().includes(seatIndex)
}

export function getNextMapVoteSelection(partial: { maps?: MapVotePick[] | null }): MapVoteSelectionUpdate | null {
  return buildMapVoteSelectionUpdate(partial)
}

export function toggleMapVoteSelectedMap(id: MapScriptId | null): MapVoteSelectionResult {
  if (id == null) return { changed: false, readyToConfirm: false }
  const currentSelection = normalizeMapVoteSelection(mapVoteSelection(), currentMode())
  const next = getNextMapVoteSelection({ maps: toggleRankedChoice(currentSelection.maps, id, MAX_MAP_VOTE_MAP_PICKS) })
  if (!next) return { changed: false, readyToConfirm: false }
  if (!next.changed) return { changed: false, readyToConfirm: next.readyToConfirm }
  return { changed: sendMapVoteSelection(next.selection), readyToConfirm: next.readyToConfirm }
}

export function confirmMapVote() {
  if (!mapVoteReadyToConfirm()) return false
  return sendMapVoteConfirm()
}
