import { Show } from 'solid-js'
import { Button } from '../components/ui/Button'
import {
  account,
  accountBusy,
  accountConfigured,
  accountFailed,
  accountHandoff,
  beginAccount,
  cancelAccount,
  endAccount,
  refreshAccount,
} from './account'
import { t } from './i18n'
import { A } from './Link'

export function AccountPanel() {
  return (
    <div>
      <Show
        when={account()}
        fallback={
          <>
            <p>{t('discord_required')}</p>
            <Show when={accountConfigured() !== false} fallback={<p class="client-muted">{t('auth_unavailable')}</p>}>
              <Button variant="primary" disabled={accountBusy()} onClick={() => void beginAccount()}>
                {t('sign_in')}
              </Button>
            </Show>
          </>
        }
      >
        {user => (
          <>
            <p>
              <A href={`/p/${encodeURIComponent(user().playerId)}`}>{user().displayName}</A>
            </p>
            <div class="client-actions">
              <Button variant="secondary" disabled={accountBusy()} onClick={() => void beginAccount(true)}>
                {t(user().steamId ? 'replace_steam' : 'link_steam')}
              </Button>
              <Show when={user().steamId}>
                <span>Steam {user().steamId}</span>
                <Button variant="danger" disabled={accountBusy()} onClick={() => void endAccount(true)}>
                  {t('unlink_steam')}
                </Button>
              </Show>
              <Button variant="danger" disabled={accountBusy()} onClick={() => void endAccount()}>
                {t('sign_out')}
              </Button>
            </div>
          </>
        )}
      </Show>
      <Show when={accountBusy()}>
        <p role="status" class={accountHandoff() ? undefined : 'sr-only'}>
          {t(accountHandoff() ? 'browser_handoff' : 'loading')}
        </p>
        <Show when={accountHandoff()}>
          <Button variant="quiet" onClick={() => void cancelAccount()}>
            {t('cancel')}
          </Button>
        </Show>
      </Show>
      <Show when={accountFailed()}>
        <p role="alert">{t('account_failed')}</p>
        <Button variant="secondary" disabled={accountBusy()} onClick={() => void refreshAccount()}>
          {t('retry')}
        </Button>
      </Show>
    </div>
  )
}
