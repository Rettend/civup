// For tests about other behaviour: pages render without reading scouting cards.
// Use with `vi.mock('../src/client/client/ScoutingProvider', () => import('./scouting-off'))`.
import type { ParentProps } from 'solid-js'

export const ScoutingProvider = (props: ParentProps) => <>{props.children}</>
export const DraftScoutingProvider = (props: ParentProps) => <>{props.children}</>
export const draftScoutingRoster = () => ({ ids: [], ladder: null })
