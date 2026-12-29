import { t } from '~/client/client/i18n'
import { IconButton } from '~/client/components/ui/IconButton'

/**
 * The corner button that opens the lobby overview. On the overview itself it is pressed and returns to the lobby or
 * match it was opened from. It looks the same on every page; place it with `pageCornerClass('end', ...)`.
 */
export function LobbyOverviewButton(props: {
  onClick: () => void
  /** Whether the overview is the page on screen. */
  active?: boolean
  class?: string
}) {
  return (
    <IconButton
      label={props.active ? t('overview_close') : t('overview')}
      tooltip={props.active ? t('overview_close') : t('overview')}
      variant="outline"
      size="lg"
      class={props.class}
      aria-pressed={props.active ? 'true' : undefined}
      data-overview-button
      onClick={() => props.onClick()}
    >
      <span class="i-ph-squares-four-bold text-base" aria-hidden="true" />
    </IconButton>
  )
}
