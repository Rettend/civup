import type { DraftCancelReason } from '@civup/game'
import type { JSX } from '@solidjs/web'
import { Show } from 'solid-js'
import { t } from '~/client/client/i18n'
import { A } from '~/client/client/Link'
import { buttonClass } from '~/client/components/ui/Button'
import { cn } from '~/client/lib/css'
import { draftStore } from '~/client/stores'
import './status-screen.css'

export type StatusTone = 'neutral' | 'accent' | 'danger'

export interface StatusScreenProps {
  icon: string
  title: JSX.Element
  /** One short line about why, shown only when the reason is known. */
  detail?: JSX.Element
  tone?: StatusTone
  /** Buttons or links under the message. */
  actions?: JSX.Element
  /** Corner buttons, such as the lobby overview button. */
  corner?: JSX.Element
  /** Extra content under the card, such as the match chat. */
  children?: JSX.Element
  /** `screen` fills the window; `area` sits inside a page that already has its own frame. */
  fill?: 'screen' | 'area'
  class?: string
}

/** A finished, cancelled or unavailable state: an icon, a title, why it happened, and what to do next. */
export function StatusScreen(props: StatusScreenProps) {
  return (
    <main class={cn('civup-status-screen', props.class)} data-fill={props.fill ?? 'screen'}>
      {props.corner}
      <section class="civup-status" role="status" data-tone={props.tone ?? 'neutral'}>
        <span class="civup-status-icon" aria-hidden="true">
          <span class={props.icon} />
        </span>
        <h1 class="civup-status-title">{props.title}</h1>
        <Show when={props.detail}>
          <p class="civup-status-detail">{props.detail}</p>
        </Show>
        <Show when={props.actions}>
          <div class="civup-status-actions">{props.actions}</div>
        </Show>
      </section>
      <Show when={props.children}>
        <div class="civup-status-extra">{props.children}</div>
      </Show>
    </main>
  )
}

/** The title, reason and icon for a match that ended before it was played. */
export function cancelledMatchStatus(reason: DraftCancelReason | null | undefined) {
  if (reason === 'revert') {
    return {
      icon: 'i-ph-arrow-u-up-left-bold',
      title: t('match_workspace_reverted'),
      detail: t('match_workspace_host_reverted'),
    }
  }
  return {
    icon: reason === 'timeout' ? 'i-ph-timer-bold' : 'i-ph-x-circle-bold',
    title: t('match_scrapped'),
    detail:
      reason === 'timeout'
        ? t('match_workspace_timeout')
        : reason === 'cancel' || reason === 'scrub'
          ? t('match_workspace_host_cancelled')
          : undefined,
  }
}

/** The screen for a scrapped match, with the reason when this client saw the draft end. */
export function CancelledMatchScreen(props: {
  matchId: string | null | undefined
  /** Overrides the reason read from the draft. */
  reason?: DraftCancelReason | null
  fill?: 'screen' | 'area'
  corner?: JSX.Element
  /** Replaces the website lobby list link, for screens that browse lobbies elsewhere. */
  onBrowse?: () => void
  children?: JSX.Element
}) {
  const reason = () => {
    if (props.reason !== undefined) return props.reason
    const draft = draftStore.state
    return draft && props.matchId && draft.matchId === props.matchId ? draft.cancelReason : null
  }
  const status = () => cancelledMatchStatus(reason())
  return (
    <StatusScreen
      icon={status().icon}
      title={status().title}
      detail={status().detail}
      fill={props.fill}
      corner={props.corner}
      actions={<BrowseLobbiesLink onClick={props.onBrowse} />}
    >
      {props.children}
    </StatusScreen>
  )
}

export function BrowseLobbiesLink(props: { variant?: 'primary' | 'secondary'; onClick?: () => void }) {
  return (
    <Show
      when={props.onClick}
      fallback={
        <A class={buttonClass(props.variant ?? 'primary')} href="/overview">
          <span class="i-ph-squares-four" aria-hidden="true" />
          {t('browse_lobbies')}
        </A>
      }
    >
      {_ => (
        <button type="button" class={buttonClass(props.variant ?? 'primary')} onClick={() => props.onClick?.()}>
          <span class="i-ph-squares-four" aria-hidden="true" />
          {t('browse_lobbies')}
        </button>
      )}
    </Show>
  )
}
