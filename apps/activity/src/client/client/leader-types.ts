import { createSignal } from 'solid-js'
import { getLeaders } from '@civup/game'
import { leadersByType, readableLeaderType } from './leader-type-map'

const [types, setTypes] = createSignal<ReadonlyMap<string, { id: string; name: string; portraitUrl?: string }>>(
  new Map(),
)
const [typesById, setTypesById] = createSignal<ReadonlyMap<string, string> | null>(null)
let requested = false

/** Loads the map from the game's leader codes (LEADER_*) to CivUp leaders once. */
export function loadLeaderTypes() {
  if (requested) return
  requested = true
  void import('@civup/civ6-mod/leader-types')
    .then(({ draftLeaderType }) => {
      const { byType, byId } = leadersByType(getLeaders, draftLeaderType)
      setTypes(byType)
      setTypesById(byId)
    })
    .catch(error => {
      requested = false
      console.error('Leader names failed to load', error)
    })
}

/** The CivUp leader id for a game leader code, once the map has loaded. */
export function leaderIdForType(type: string | null | undefined): string | null {
  loadLeaderTypes()
  return type ? (types().get(type)?.id ?? null) : null
}

/** The game's leader code for a CivUp leader, null when there is none, or undefined while the map loads. */
export function leaderTypeForId(id: string | null | undefined): string | null | undefined {
  loadLeaderTypes()
  const known = typesById()
  return known ? (known.get(id ?? '') ?? null) : undefined
}

/** The leader's CivUp name, or a readable form of the game's leader code. */
export function leaderNameForType(type: string): string {
  loadLeaderTypes()
  return types().get(type)?.name ?? readableLeaderType(type)
}

/** The name and portrait a pace card shows for a leader code. */
export function paceLeader(type: string): { name: string; portraitUrl?: string } {
  return types().get(type) ?? { name: leaderNameForType(type) }
}
