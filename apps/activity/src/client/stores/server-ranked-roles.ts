import type { LobbyRankedRolesSnapshot, RankedRoleOptionSnapshot } from './connection-store'
import type { Accessor } from 'solid-js'
import { createSignal } from 'solid-js'
import { activityApiGet } from '../lib/activity-request'

const [options, setOptions] = createSignal<RankedRoleOptionSnapshot[]>([])
let requested = false

/** The signed-in server's rank roles with their live Discord colors, loaded once per page. Empty until loaded. */
export function useServerRankedRoleOptions(): Accessor<RankedRoleOptionSnapshot[]> {
  if (!requested) {
    requested = true
    activityApiGet<LobbyRankedRolesSnapshot>('/api/lobby-ranks/server').then(
      snapshot => setOptions(snapshot?.options ?? []),
      error => {
        requested = false
        console.error('Failed to load the server rank roles:', error)
      },
    )
  }
  return options
}
