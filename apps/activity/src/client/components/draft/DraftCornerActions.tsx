import { Show } from 'solid-js'
import { cn } from '~/client/lib/css'
import { isMobileLayout } from '~/client/stores'
import { pageCornerClass } from '../ui/page-corner'
import { LobbyOverviewButton } from './LobbyOverviewButton'
import { SteamLobbyButton } from './SteamLobbyButton'

/** Place the draft's actions in the same corners on the board and on match status screens. */
export function DraftCornerActions(props: {
  /** Omit to hide the Steam button, or pass null when no link has been set. */
  steamLobbyLink?: string | null
  onSaveSteamLink?: (link: string | null) => void
  savePending?: boolean
  onSwitchTarget?: () => void
}) {
  return (
    <>
      <Show when={props.steamLobbyLink !== undefined}>
        <SteamLobbyButton
          steamLobbyLink={props.steamLobbyLink ?? null}
          onSaveSteamLink={props.onSaveSteamLink}
          savePending={props.savePending}
          class={cn(pageCornerClass('start', isMobileLayout()), 'h-9 w-9')}
        />
      </Show>
      <Show when={props.onSwitchTarget}>
        <div class={pageCornerClass('end', isMobileLayout())}>
          <LobbyOverviewButton onClick={() => props.onSwitchTarget?.()} />
        </div>
      </Show>
    </>
  )
}
