import { useLocation, useNavigate } from '@solidjs/router'
import { onSettled, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { StatusScreen } from '../../components/StatusScreen'
import { ActivityRedirectingPage } from '../activity-context'

/** Unknown paths open the lobby list, except browser links, which stay on /web/ while the website is closed. */
export default function ActivityRedirectRoute() {
  const navigate = useNavigate()
  const location = useLocation()
  const browserLink = () => location.pathname === '/web' || location.pathname.startsWith('/web/')
  onSettled(() => {
    if (!browserLink()) navigate('/overview', { replace: true, scroll: false })
  })
  return (
    <Show when={browserLink()} fallback={<ActivityRedirectingPage />}>
      <StatusScreen
        icon="i-ph-link-break-bold"
        title={t('browser_link_unknown_title')}
        detail={t('browser_link_unknown_detail')}
      />
    </Show>
  )
}
