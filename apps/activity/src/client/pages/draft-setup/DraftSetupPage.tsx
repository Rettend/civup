import type { DraftSetupPageProps } from './types'
import type { LobbyArrangeStrategy } from '~/client/stores'
import { Show } from 'solid-js'
import { t } from '~/client/client/i18n'
import { IconButton } from '~/client/components/ui/IconButton'
import { FloatingUiScaleMenu } from '~/client/components/ui/UiScaleMenu'
import { cn } from '~/client/lib/css'
import { DraftSetupActions } from './DraftSetupActions'
import { DraftSetupConfigPanel } from './DraftSetupConfigPanel'
import { DraftSetupHeader } from './DraftSetupHeader'
import { DraftSetupMiniView } from './DraftSetupMiniView'
import { DraftSetupPlayersPanel } from './DraftSetupPlayersPanel'
import { useDraftSetupState } from './useDraftSetupState'
import './draft-setup-workspace.css'

export function DraftSetupPage(props: DraftSetupPageProps) {
  const state = useDraftSetupState(props)
  const workspace = () => props.presentation === 'workspace'

  return (
    <Show
      when={!workspace() && state.layout.isMiniView()}
      fallback={
        <div
          class={[
            'draft-setup-shell text-fg font-sans bg-bg flex flex-col relative overflow-y-auto min-h-dvh lg:h-[var(--civup-scaled-viewport-height,100dvh)] lg:min-h-0 lg:overflow-hidden',
            { 'draft-setup-workspace': workspace() },
          ]}
        >
          <Show when={!workspace()}>
            <FloatingUiScaleMenu />
          </Show>
          <DraftSetupHeader
            header={state.header}
            isMobileLayout={state.layout.isMobileLayout()}
            onSwitchTarget={props.onSwitchTarget}
            presentation={props.presentation}
          />

          <div
            class={cn(
              'mx-auto p-3 flex w-full max-w-5xl flex-col gap-3 sm:px-6 sm:py-4 sm:gap-6 lg:flex-1 lg:min-h-0 lg:overflow-hidden',
              workspace() && 'draft-setup-workspace-content',
            )}
          >
            <div
              class={cn(
                'gap-3 grid grid-cols-1 sm:gap-4 lg:min-h-0 lg:overflow-hidden lg:grid-cols-[minmax(0,1fr)_320px] lg:grid-rows-[minmax(0,1fr)]',
                !workspace() && state.layout.desktopSetupPanelMaxHeightClass(),
                workspace() && 'draft-setup-workspace-grid',
              )}
            >
              <div class="draft-setup-roster p-3 rounded-lg bg-bg-subtle flex flex-col min-w-0 sm:p-4 lg:min-h-0 lg:overflow-hidden lg:h-full">
                <div class="text-xs text-fg-subtle tracking-widest font-bold mb-2 flex gap-3 uppercase items-center justify-between relative sm:mb-3">
                  <span>{t('players')}</span>
                  <Show when={state.players.arrangeEvent()}>
                    {event => (
                      <LastArrangeIndicator
                        strategy={event().strategy}
                        isTeamMode={state.players.isTeamMode()}
                        mode={state.config.lobbyMode()}
                      />
                    )}
                  </Show>
                </div>

                <div class="draft-setup-roster-seats lg:pr-1 lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
                  <DraftSetupPlayersPanel state={state.players} presentation={props.presentation} />

                  <Show when={state.players.teamCountToggle.show()}>
                    <div class="mt-2 flex flex-col gap-2 sm:mt-4">
                      <div class="flex gap-3 items-center justify-center">
                        <div class="bg-border-subtle flex-1 h-px" />
                        <IconButton
                          label={state.players.teamCountToggle.label()}
                          tooltip={
                            state.players.teamCountToggle.title() !== state.players.teamCountToggle.label()
                              ? state.players.teamCountToggle.title()
                              : undefined
                          }
                          class={cn(
                            'border rounded-full flex h-8 w-8 items-center justify-center transition-colors',
                            state.players.teamCountToggle.canToggle()
                              ? 'border-border text-fg-muted hover:text-fg hover:border-border-hover hover:bg-bg-muted/40 cursor-pointer'
                              : 'border-border-subtle text-fg-subtle/60 cursor-default',
                          )}
                          disabled={!state.players.teamCountToggle.canToggle()}
                          onClick={() => void state.players.teamCountToggle.toggle()}
                        >
                          <span
                            class={cn(
                              state.players.teamCountToggle.expanded() ? 'i-ph-minus-bold' : 'i-ph-plus-bold',
                              'text-sm',
                            )}
                          />
                        </IconButton>
                        <div class="bg-border-subtle flex-1 h-px" />
                      </div>
                    </div>
                  </Show>
                </div>
                <Show when={workspace()}>
                  <div class="draft-setup-workspace-actions">
                    <DraftSetupActions actions={state.actions} status={state.status} icons />
                  </div>
                  <Show when={props.rosterFooter}>
                    <div class="draft-setup-roster-footer">{props.rosterFooter}</div>
                  </Show>
                </Show>
              </div>

              <Show
                when={props.gameSettingsPanel || workspace()}
                fallback={<DraftSetupConfigPanel state={state.config} />}
              >
                <aside class="draft-setup-settings-column min-w-0 lg:min-h-0 lg:overflow-y-auto">
                  <DraftSetupConfigPanel state={state.config} presentation={props.presentation} />
                  {props.gameSettingsPanel}
                </aside>
              </Show>
            </div>

            <Show when={!workspace()}>
              <DraftSetupActions actions={state.actions} status={state.status} />
            </Show>
          </div>
        </div>
      }
    >
      <DraftSetupMiniView mini={state.mini} />
    </Show>
  )
}

function LastArrangeIndicator(props: { strategy: LobbyArrangeStrategy; isTeamMode: boolean; mode: string }) {
  const label = () => getLastArrangeLabel(props.strategy, props.isTeamMode, props.mode)

  return (
    <span
      class="text-[11px] text-fg-subtle leading-none tracking-normal font-medium px-2 py-1 border border-border-subtle rounded-full bg-bg-muted/25 inline-flex gap-1.5 normal-case items-center right-0 top-1/2 absolute -translate-y-1/2"
      aria-label={t('draft_setup_last_used', { label: label() })}
    >
      <span>{label()}</span>
      <span class={cn(getLastArrangeIconClass(props.strategy), 'text-xs text-accent')} aria-hidden="true" />
    </span>
  )
}

function getLastArrangeLabel(strategy: LobbyArrangeStrategy, isTeamMode: boolean, mode: string) {
  switch (strategy) {
    case 'balance':
      return isTeamMode ? t('draft_setup_teams_balanced') : t('draft_setup_seats_balanced')
    case 'shuffle-teams':
      return mode === '1v1' ? t('draft_setup_first_pick_randomized') : t('draft_setup_teams_shuffled')
    default:
      return isTeamMode ? t('draft_setup_players_shuffled') : t('draft_setup_seats_randomized')
  }
}

function getLastArrangeIconClass(strategy: LobbyArrangeStrategy) {
  switch (strategy) {
    case 'balance':
      return 'i-ph:scales-bold'
    case 'shuffle-teams':
      return 'i-ph:arrows-clockwise-bold'
    default:
      return 'i-ph:shuffle-simple-bold'
  }
}
