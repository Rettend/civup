import type { PlayerDataExportState } from '~/client/lib/player-data-export'
import type { ActivityTargetOption } from '~/client/stores'
import { Show } from 'solid-js'
import { LobbyOverviewButton } from '~/client/components/draft/LobbyOverviewButton'
import { Button } from '~/client/components/ui/Button'
import { pageCornerClass } from '~/client/components/ui/page-corner'
import { isMiniView, isMobileLayout } from '~/client/stores'
import { LobbyOverviewTargetPicker } from './LobbyOverviewTargetPicker'

export interface LobbyOverviewPageProps {
  options: ActivityTargetOption[]
  busy?: boolean
  selectedKey?: string | null
  error?: string | null
  onSelect: (option: ActivityTargetOption) => void
  onResume?: () => void
  onPractice?: () => void
  onUpload?: () => void
  onFolderUpload?: () => void
  onCatalog?: () => void
  onExportData?: () => void
  playerDataExportState?: PlayerDataExportState
}

export function LobbyOverviewPage(props: LobbyOverviewPageProps) {
  const exportButtonLabel = () => {
    const state = props.playerDataExportState
    if (state?.status === 'ready') return 'Download Again'
    if (state?.status === 'estimating') return 'Estimating...'
    if (state?.status === 'estimate') return 'Confirm Export'
    if (state?.status === 'loading') return 'Exporting Data'
    if (state?.status === 'error') return state.retry === 'estimate' ? 'Retry Estimate' : 'Retry Export'
    return 'Export Data'
  }

  const exportButtonAriaLabel = () => {
    const state = props.playerDataExportState
    if (state?.status === 'ready') return 'Download data again'
    if (state?.status === 'estimate') return 'Confirm data export'
    if (state?.status === 'error')
      return state.retry === 'estimate' ? 'Retry data export estimate' : 'Retry data export'
    return 'Export data'
  }

  return (
    <Show
      when={isMiniView()}
      fallback={
        <main class="text-text-primary bg-bg-primary font-sans min-h-screen relative overflow-y-auto">
          <Show when={props.onResume}>
            <div class={pageCornerClass('end', isMobileLayout())}>
              <LobbyOverviewButton active onClick={() => props.onResume?.()} />
            </div>
          </Show>
          <div class="mx-auto px-4 py-4 pb-44 w-full max-w-[1600px] sm:px-6 sm:pb-32">
            <TargetPickerPanel {...props} />
          </div>
          <Show when={props.onPractice || props.onCatalog || props.onExportData}>
            <div
              class="px-4 flex flex-wrap justify-center gap-3 bottom-4 left-0 right-0 absolute z-20"
              data-overview-actions
            >
              <Show when={props.onCatalog}>
                <Button onClick={() => props.onCatalog?.()}>
                  <span class="i-ph-folder-open" aria-hidden="true" />
                  Saved Games
                </Button>
              </Show>
              <Show when={props.onPractice}>
                <Button onClick={() => props.onPractice?.()}>
                  <span class="i-ph-game-controller" aria-hidden="true" />
                  Practice
                </Button>
              </Show>
              <Show when={props.onExportData}>
                <Button
                  disabled={
                    props.playerDataExportState?.status === 'loading' ||
                    props.playerDataExportState?.status === 'estimating'
                  }
                  aria-label={exportButtonAriaLabel()}
                  onClick={() => props.onExportData?.()}
                >
                  <span
                    class={
                      props.playerDataExportState?.status === 'loading' ||
                      props.playerDataExportState?.status === 'estimating'
                        ? 'i-gg:spinner'
                        : 'i-ph-file-xls'
                    }
                    aria-hidden="true"
                  />
                  {exportButtonLabel()}
                </Button>
              </Show>
              <PlayerDataExportStatus state={props.playerDataExportState} />
            </div>
          </Show>
        </main>
      }
    >
      <TargetPickerPanel {...props} mini />
    </Show>
  )
}

function PlayerDataExportStatus(props: { state?: PlayerDataExportState }) {
  const message = () => {
    const state = props.state
    if (!state || state.status === 'idle' || state.status === 'ready') return null
    if (state.status === 'error') return state.message
    if (state.status === 'estimating') return 'Estimating export size and capacity...'
    if (state.status === 'estimate') return exportEstimateMessage(state.estimate)
    if (state.phase === 'players') return `Loading players: ${state.players.toLocaleString()}`
    if (state.phase === 'matches') return `Loading matches: ${state.matches.toLocaleString()}`
    return `Building workbook from ${state.players.toLocaleString()} players and ${state.matches.toLocaleString()} matches...`
  }

  return (
    <Show when={props.state?.status === 'ready' || message()}>
      <div class="text-xs text-fg-muted basis-full text-center break-words" role="status">
        <Show when={props.state?.status === 'ready'} fallback={message()}>
          <span>{props.state?.status === 'ready' ? `${props.state.filename} is ready.` : ''}</span>
        </Show>
      </div>
    </Show>
  )
}

function exportEstimateMessage(estimate: Extract<PlayerDataExportState, { status: 'estimate' }>['estimate']): string {
  const d1Share = formatAllowanceRange(
    estimate.d1RowsRead.lowEstimate,
    estimate.d1RowsRead.highEstimate,
    estimate.dailyFreeAllowance.d1RowsRead,
  )
  return `Estimate: ${estimate.rows.players.toLocaleString()} players, ${estimate.rows.matches.toLocaleString()} matches, ${estimate.rows.participants.toLocaleString()} participants; ${estimate.d1RowsRead.lowEstimate.toLocaleString()}-${estimate.d1RowsRead.highEstimate.toLocaleString()} database reads (${d1Share} of the daily allowance).`
}

function formatAllowanceRange(low: number, high: number, allowance: number): string {
  const lowPercentage = (low / allowance) * 100
  const highPercentage = (high / allowance) * 100
  if (highPercentage > 0 && highPercentage < 0.1) return 'under 0.1%'
  const roundedLow = Math.round(lowPercentage * 10) / 10
  const roundedHigh = Math.round(highPercentage * 10) / 10
  return roundedLow === roundedHigh ? `${roundedHigh}%` : `${roundedLow}-${roundedHigh}%`
}

function TargetPickerPanel(props: LobbyOverviewPageProps & { mini?: boolean }) {
  return (
    <div class="flex flex-col gap-4">
      <LobbyOverviewTargetPicker
        mini={props.mini}
        error={props.error}
        options={props.options}
        busy={props.busy}
        selectedKey={props.selectedKey ?? null}
        onSelect={props.onSelect}
      />

      <Show when={!props.mini && props.error}>
        <div class="text-sm text-danger px-4 py-3 border border-danger/25 rounded-xl bg-danger/10">{props.error}</div>
      </Show>
    </div>
  )
}
