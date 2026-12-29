import type { ActivityState } from '../activity-context'
import { createMemo, Match, Switch } from 'solid-js'
import { LobbyOverviewPage } from '../../pages/lobby-overview'
import {
  ActivityErrorPage,
  ActivityLoadingPage,
  ActivityRedirectingPage,
  useActivityController,
} from '../activity-context'

type ErrorState = Extract<ActivityState, { status: 'error' }>

export default function LobbyOverviewRoute() {
  const activity = useActivityController()
  // Refreshes replace the state object and the lobby list; keep the page mounted and pass the new values through.
  const view = createMemo(() => activity.state().status)
  const error = (): ErrorState | null => {
    const state = activity.state()
    return state.status === 'error' ? state : null
  }

  return (
    <Switch fallback={<ActivityRedirectingPage />}>
      <Match when={view() === 'loading'}>
        <ActivityLoadingPage />
      </Match>
      <Match when={view() === 'error'}>
        <ActivityErrorPage message={error()?.message ?? ''} onRetry={error()?.onRetry} signInUrl={error()?.signInUrl} />
      </Match>
      <Match when={view() === 'overview'}>
        <LobbyOverviewPage
          options={activity.availableTargets()}
          busy={activity.pickerBusy()}
          selectedKey={activity.currentTargetKey()}
          error={activity.pickerError()}
          onSelect={activity.handleTargetSelection}
          onResume={activity.canResumeSelection() ? activity.restoreLastSelection : undefined}
          onPractice={activity.openPractice}
          onUpload={activity.openAutosaveUpload}
          onFolderUpload={activity.openAutosaveFolderUpload}
          onCatalog={activity.canViewAutosaveCatalog() ? activity.openAutosaveCatalog : undefined}
          onExportData={activity.canExportPlayerData() ? activity.exportPlayerData : undefined}
          playerDataExportState={activity.playerDataExportState()}
        />
      </Match>
    </Switch>
  )
}
