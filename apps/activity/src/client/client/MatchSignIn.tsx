import { onSettled, Show } from 'solid-js'
import { Button, buttonClass } from '../components/ui/Button'
import { browserSignInUrl } from '../platform/browser-platform'
import { isDesktop } from '../platform/desktop-platform'
import { accountBusy, accountConfigured, accountFailed, beginAccount, cancelAccount, refreshAccount } from './account'
import { ensureAccountInitialized } from './account-startup'
import { t } from './i18n'

/** Browser links retain the match URL; desktop keeps the route during its native handoff. */
export function MatchSignIn(props: { message?: string; retry?: boolean }) {
  onSettled(() => {
    void ensureAccountInitialized().catch(error => console.error('Account setup failed', error))
  })
  return (
    <div class="client-page client-sign-in">
      <p>{props.message ?? t('discord_required')}</p>
      <Show when={accountConfigured() !== false} fallback={<p class="client-muted">{t('auth_unavailable')}</p>}>
        <div class="client-actions">
          <Show
            when={isDesktop()}
            fallback={
              <a class={buttonClass('primary')} href={browserSignInUrl()} rel="external">
                <span class="i-ph-discord-logo" aria-hidden="true" />
                {t('sign_in')}
              </a>
            }
          >
            <Button variant="primary" disabled={accountBusy()} onClick={() => void beginAccount()}>
              <span class="i-ph-discord-logo" aria-hidden="true" />
              {t('sign_in')}
            </Button>
          </Show>
          <Show when={accountBusy()}>
            <Button variant="secondary" onClick={() => void cancelAccount()}>
              {t('cancel')}
            </Button>
          </Show>
        </div>
      </Show>
      <Show when={accountBusy()}>
        <p role="status">{t('browser_handoff')}</p>
      </Show>
      <Show when={accountFailed()}>
        <p role="alert">{t('account_failed')}</p>
        <Show when={props.retry !== false}>
          <div class="client-actions">
            <Button variant="secondary" onClick={() => void refreshAccount()}>
              <span class="i-ph-arrow-clockwise" aria-hidden="true" />
              {t('retry')}
            </Button>
          </div>
        </Show>
      </Show>
    </div>
  )
}
