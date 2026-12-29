import LobbyBrowser from './LobbyBrowser'

// The existing routed overview owns selection/live updates once authenticated.
// Never synthesize a roster or subscribe to a second overview feed here.
export default function OverviewPage() {
  return <LobbyBrowser />
}
