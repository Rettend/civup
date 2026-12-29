import type { PlayerDataExportState } from '../lib/player-data-export'
import type {
  ActivityLaunchSelection,
  ActivityTargetOption,
  LobbyJoinEligibilitySnapshot,
  LobbySnapshot,
} from '../stores'
import type { SessionStateSnapshot } from '@civup/session'
import type { JSX } from '@solidjs/web'
import type { Accessor } from 'solid-js'
import { createContext, Show, useContext } from 'solid-js'
import { t } from '../client/i18n'
import { CopyDiagnostics } from '../components/CopyDiagnostics'
import { StatusScreen } from '../components/StatusScreen'
import { Button, buttonClass } from '../components/ui/Button'

export type ActivityState =
  | { status: 'loading' }
  | { status: 'error'; message: string; onRetry?: () => void; signInUrl?: string }
  | { status: 'overview' }
  | {
      status: 'lobby-waiting'
      lobby: LobbySnapshot
      joinPending: boolean
      joinEligibility: LobbyJoinEligibilitySnapshot
    }
  | {
      status: 'authenticated'
      matchId: string
      autoStart: boolean
      steamLobbyLink: string | null
      sessionAccessToken: string | null
      lobbyId: string | null
      lobbyMode: string | null
      reported: boolean
      cancelled?: boolean
    }

export interface ActivityControllerContextValue {
  newFeaturesEnabled: Accessor<boolean>
  selectedSession?: Accessor<SessionStateSnapshot | null>
  playerId?: Accessor<string | null>
  canSwitchTargets: boolean
  canResumeSelection: () => boolean
  state: Accessor<ActivityState>
  availableTargets: Accessor<ActivityTargetOption[]>
  pickerBusy: Accessor<boolean>
  pickerError: Accessor<string | null>
  lastResolvedSelection: Accessor<ActivityLaunchSelection | null>
  currentTargetKey: () => string | null
  openOverview: (options?: { replace?: boolean }) => void
  openPractice: () => void
  openAutosaveUpload: () => void
  openAutosaveFolderUpload: () => void
  openAutosaveCatalog: () => void
  canViewAutosaveCatalog: () => boolean
  canExportPlayerData: () => boolean
  exportPlayerData: () => Promise<void>
  playerDataExportState: Accessor<PlayerDataExportState>
  handleTargetSelection: (option: ActivityTargetOption, isCurrent?: () => boolean) => Promise<void>
  restoreLastSelection: () => Promise<void>
  transitionToDraft: (
    matchId: string,
    autoStart: boolean,
    steamLobbyLink: string | null,
    sessionAccessToken: string | null,
  ) => void
  /** Reconnects every live connection right away, for the Reconnect button after a connection gave up. */
  reconnect?: () => void
}

export const ActivityControllerContext = createContext<ActivityControllerContextValue>()

export function useActivityController(): ActivityControllerContextValue {
  return useContext(ActivityControllerContext)
}

export function draftScoutingEnabled(session: SessionStateSnapshot | null | undefined, matchId: string): boolean {
  return session?.session.matchId === matchId && session.session.scoutingEnabled !== false
}

export function ActivityLoadingPage(): JSX.Element {
  return (
    <main class="text-fg font-sans bg-bg flex min-h-screen items-center justify-center">
      <div class="text-center">
        <div class="text-2xl text-accent font-bold mb-2">CivUp</div>
        <div class="text-sm text-fg-muted">Connecting to CivUp...</div>
        <CopyDiagnostics />
      </div>
    </main>
  )
}

export function ActivityErrorPage(props: { message: string; onRetry?: () => void; signInUrl?: string }): JSX.Element {
  return (
    <Show
      when={props.signInUrl}
      fallback={
        <StatusScreen
          icon="i-ph-plugs-bold"
          tone="danger"
          title="Connection Failed"
          detail={props.message}
          actions={
            <Show when={props.onRetry}>
              <Button variant="primary" onClick={() => props.onRetry?.()}>
                <span class="i-ph-arrow-clockwise" aria-hidden="true" />
                {t('retry')}
              </Button>
            </Show>
          }
          corner={<CopyDiagnostics />}
        />
      }
    >
      {signInUrl => (
        <StatusScreen
          icon="i-ph-discord-logo-bold"
          tone="accent"
          title={t('sign_in_required_title')}
          detail={props.message}
          actions={
            <a class={buttonClass('primary')} href={signInUrl()} rel="external">
              {t('sign_in')}
            </a>
          }
        />
      )}
    </Show>
  )
}

/** Shown over a lobby or the overview when its connection gave up, instead of silently showing old state. */
export function ConnectionLostNotice(props: { onReconnect: () => void }): JSX.Element {
  return (
    <div class="px-4 flex pointer-events-none justify-center inset-x-0 bottom-4 fixed z-[70]">
      <div
        role="alert"
        class="text-sm text-fg px-4 py-2.5 border border-border rounded-2xl bg-bg-subtle/95 flex gap-3 shadow-2xl shadow-black/30 pointer-events-auto items-center backdrop-blur-sm"
      >
        <span class="i-ph-plugs-bold text-lg text-danger shrink-0" aria-hidden="true" />
        <span>{t('connection_lost')}</span>
        <Button variant="primary" size="sm" onClick={() => props.onReconnect()}>
          <span class="i-ph-arrow-clockwise" aria-hidden="true" />
          {t('reconnect')}
        </Button>
      </div>
    </div>
  )
}

export function ActivityRedirectingPage(): JSX.Element {
  return (
    <main class="text-fg font-sans bg-bg flex min-h-screen items-center justify-center">
      <div class="text-center">
        <div class="text-2xl text-accent font-bold mb-2">CivUp</div>
        <div class="text-sm text-fg-muted">Opening activity...</div>
      </div>
    </main>
  )
}
