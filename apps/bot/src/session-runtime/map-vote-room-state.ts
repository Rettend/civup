import type {
  DraftState,
  GameMode,
  MapVotePhase,
  MapVoteSelection,
  ResolvedMapVoteResult,
  RevealedMapVoteSeatBallot,
} from '@civup/game'
import type { DraftRuntimeConfig } from '@civup/session'
import {
  DEFAULT_MAP_VOTE_SELECTION,
  draftFormatMap,
  isMapScriptId,
  isMapVoteMapId,
  isMapVoteSelectionConfirmable,
  MAX_MAP_VOTE_MAP_PICKS,
  normalizeMapVoteEnabled,
  normalizeMapVoteSelection,
} from '@civup/game'

export interface StoredMapVoteState {
  enabled: boolean
  phase: MapVotePhase
  endsAt: number | null
  selections: Record<number, MapVoteSelection>
  confirmations: Record<number, boolean>
  revealedVotes: RevealedMapVoteSeatBallot[] | null
  result: ResolvedMapVoteResult | null
}

export type MapVoteSelectionUpdateResult = StoredMapVoteState | 'inactive' | 'locked'

export const EMPTY_STORED_MAP_VOTE_STATE: StoredMapVoteState = {
  enabled: false,
  phase: 'idle',
  endsAt: null,
  selections: {},
  confirmations: {},
  revealedVotes: null,
  result: null,
}

export function isMapVoteVoting(mapVoteState: StoredMapVoteState): boolean {
  return mapVoteState.enabled && mapVoteState.phase === 'voting'
}

export function isMapVoteInProgress(mapVoteState: StoredMapVoteState): boolean {
  return mapVoteState.enabled && (mapVoteState.phase === 'voting' || mapVoteState.phase === 'reveal')
}

export function isValidMapVoteSelectionInput(selection: { maps?: unknown } | null | undefined): boolean {
  if (!Array.isArray(selection?.maps) || selection.maps.length > MAX_MAP_VOTE_MAP_PICKS) return false
  if (selection.maps.every(map => typeof map === 'string' && isMapVoteMapId(map)))
    return new Set(selection.maps).size === selection.maps.length
  return (
    selection.maps.every(pick => typeof pick?.map === 'string' && isMapScriptId(pick.map)) &&
    new Set(selection.maps.map(pick => pick.map)).size === selection.maps.length
  )
}

export function applyMapVoteSelectionUpdate(
  mapVoteState: StoredMapVoteState,
  seatIndex: number,
  selection: MapVoteSelection,
  mode: GameMode,
): MapVoteSelectionUpdateResult {
  if (!mapVoteState.enabled || mapVoteState.phase !== 'voting') return 'inactive'
  if (mapVoteState.confirmations[seatIndex] === true) return 'locked'
  const normalizedSelection = normalizeMapVoteSelection(selection, mode)

  return {
    ...mapVoteState,
    selections: {
      ...mapVoteState.selections,
      [seatIndex]: {
        maps: [...normalizedSelection.maps],
      },
    },
  }
}

export { isMapVoteSelectionConfirmable }

export function createInitialMapVoteState(
  state: DraftState,
  config: DraftRuntimeConfig,
  redDeath: boolean,
): StoredMapVoteState {
  const enabled = normalizeMapVoteEnabled(
    draftFormatMap.get(config.formatId)?.gameMode ?? 'ffa',
    config.mapVoteEnabled === true,
    { redDeath },
  )
  if (!enabled) return { ...EMPTY_STORED_MAP_VOTE_STATE }

  const selections: Record<number, MapVoteSelection> = {}
  const confirmations: Record<number, boolean> = {}
  for (let seatIndex = 0; seatIndex < state.seats.length; seatIndex++) {
    selections[seatIndex] = {
      maps: [...DEFAULT_MAP_VOTE_SELECTION.maps],
    }
    confirmations[seatIndex] = false
  }

  return {
    enabled,
    phase: 'idle',
    endsAt: null,
    selections,
    confirmations,
    revealedVotes: null,
    result: null,
  }
}
