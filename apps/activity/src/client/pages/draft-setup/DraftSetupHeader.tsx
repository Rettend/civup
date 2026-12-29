import type { useDraftSetupState } from './useDraftSetupState'
import { Show } from 'solid-js'
import { t } from '~/client/client/i18n'
import { LobbyOverviewButton } from '~/client/components/draft/LobbyOverviewButton'
import { SteamLobbyButton } from '~/client/components/draft/SteamLobbyButton'
import { pageCornerClass } from '~/client/components/ui/page-corner'
import { cn } from '~/client/lib/css'
import { buildRolePillStyle } from './helpers'

type DraftSetupHeaderState = ReturnType<typeof useDraftSetupState>['header']

interface DraftSetupHeaderProps {
  header: DraftSetupHeaderState
  isMobileLayout: boolean
  onSwitchTarget?: () => void
  presentation?: 'workspace' | 'activity'
}

export function DraftSetupHeader(props: DraftSetupHeaderProps) {
  const header = () => props.header
  return (
    <div
      class={cn('draft-setup-header', props.presentation === 'workspace' ? 'draft-setup-workspace-header' : 'contents')}
    >
      <div class={cn('draft-setup-header-links flex gap-2 items-center', pageCornerClass('end', props.isMobileLayout))}>
        <Show when={props.onSwitchTarget}>
          <LobbyOverviewButton onClick={() => props.onSwitchTarget?.()} />
        </Show>
      </div>

      <SteamLobbyButton
        steamLobbyLink={header().steamLobbyLink()}
        onSaveSteamLink={header().canSaveSteamLobbyLink() ? header().saveSteamLobbyLink : undefined}
        class={cn('draft-setup-header-steam h-9 w-9', pageCornerClass('start', props.isMobileLayout))}
      />

      <div
        class={cn(
          'draft-setup-heading grid grid-cols-[2.25rem_minmax(0,1fr)_2.25rem] items-center',
          props.presentation !== 'workspace' && props.isMobileLayout && 'pt-12 px-4',
        )}
      >
        <div class="h-9 w-9" />
        <div class="text-center min-w-0">
          <div class="relative inline-flex flex-col items-center max-w-full sm:inline-block">
            <h1 class="text-xl text-heading mb-1 sm:text-2xl">
              {props.presentation === 'workspace' ? t('lobby_title') : t('draft_setup_title')}
            </h1>
            <Show when={header().lobbyRank()}>
              {rank => (
                <span
                  class="draft-setup-lobby-rank text-[11px] leading-none font-semibold px-2 py-1 border rounded-full bg-bg-muted/40 inline-flex whitespace-nowrap items-center justify-center max-sm:mb-1 max-sm:max-w-full sm:absolute sm:left-full sm:top-1/2 sm:ml-3 sm:-translate-y-[calc(50%+0.125rem)]"
                  style={buildRolePillStyle(rank().color)}
                >
                  <span class="truncate">
                    {rank().label} {t('draft_setup_lobby_rank_suffix')}
                  </span>
                </span>
              )}
            </Show>
          </div>
          <span class={cn('block text-sm font-medium', header().modeLabelClass())}>{header().formatLabel()}</span>
        </div>
        <div class="h-9 w-9" />
      </div>
    </div>
  )
}
