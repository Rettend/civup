import { useNavigate } from '@solidjs/router'
import { createSignal } from 'solid-js'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { t } from './i18n'

export function ResultPrompt(props: { session: string; path: string }) {
  const navigate = useNavigate()
  const [dismissed, dismiss] = createSignal('')
  const result = () => `/match/${encodeURIComponent(props.session)}/result`
  const close = () => dismiss(props.session)
  return (
    <Dialog
      open={dismissed() !== props.session && props.path !== result()}
      title={t('capture_result')}
      closeLabel={t('close')}
      onClose={close}
    >
      <div class="client-setting-row">
        <Button variant="secondary" onClick={close}>
          {t('capture_continue')}
        </Button>
        <Button
          variant="primary"
          onClick={() => {
            close()
            navigate(result())
          }}
        >
          {t('match_workspace_report_result')}
        </Button>
      </div>
    </Dialog>
  )
}
