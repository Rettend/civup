import { IconButton } from '../components/ui/IconButton'
import { desktopPlatform } from '../platform/desktop-platform'
import { t } from './i18n'

export function ClientWindowControls(props: { onAction: (action: () => Promise<unknown>) => void }) {
  return (
    <div class="client-window-controls">
      <IconButton label={t('minimize')} side="bottom" onClick={() => props.onAction(desktopPlatform.minimize)}>
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="M0 5h10" stroke="currentColor" stroke-width="1" />
        </svg>
      </IconButton>
      <IconButton label={t('maximize')} side="bottom" onClick={() => props.onAction(desktopPlatform.maximize)}>
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <rect x=".5" y=".5" width="9" height="9" rx="1.5" fill="none" stroke="currentColor" stroke-width="1" />
        </svg>
      </IconButton>
      <IconButton
        class="client-window-close"
        label={t('close')}
        side="bottom"
        onClick={() => props.onAction(desktopPlatform.close)}
      >
        <svg viewBox="0 0 10 10" aria-hidden="true">
          <path d="m.5.5 9 9m0-9-9 9" stroke="currentColor" stroke-width="1" />
        </svg>
      </IconButton>
    </div>
  )
}
