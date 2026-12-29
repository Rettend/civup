import type { useDraftSetupState } from './useDraftSetupState'
import { Show } from 'solid-js'
import { t } from '~/client/client/i18n'
import { motionEnabled } from '~/client/client/preferences'
import { StatusIcon } from '~/client/components/mod-check/ModCheck'
import { Button } from '~/client/components/ui/Button'
import { IconButton } from '~/client/components/ui/IconButton'

type DraftSetupActionsState = ReturnType<typeof useDraftSetupState>['actions']
type DraftSetupStatusState = ReturnType<typeof useDraftSetupState>['status']

/** The desktop workspace shows icons on these buttons; the Activity keeps text-only buttons. */
function ActionIcon(props: { show?: boolean; class: string }) {
  return (
    <Show when={props.show}>
      <span class={props.class} aria-hidden="true" />
    </Show>
  )
}

export function DraftSetupActions(props: {
  actions: DraftSetupActionsState
  status: DraftSetupStatusState
  icons?: boolean
}) {
  const actions = () => props.actions
  const status = () => props.status

  return (
    <div class="flex w-full shrink-0 justify-center lg:mt-auto">
      <Show
        when={actions().isHost()}
        fallback={<GuestActions actions={actions()} status={status()} icons={props.icons} />}
      >
        <Show when={!actions().isLobbyMode()} fallback={<HostLobbyActions actions={actions()} icons={props.icons} />}>
          <div class="flex flex-col gap-2 items-center">
            <span class="text-sm text-fg-subtle">{status().text()}</span>
            <div class="flex max-w-full flex-wrap gap-3 items-center justify-center">
              <Button variant="primary" disabled={actions().pending.start()} onClick={() => void actions().sendStart()}>
                <ActionIcon show={props.icons} class="i-ph-play-fill" />
                {t(actions().pending.start() ? 'draft_setup_starting' : 'draft_setup_start')}
              </Button>
              <Button variant="danger" onClick={() => void actions().cancel()}>
                <ActionIcon show={props.icons} class="i-ph-x-circle" />
                {t('draft_setup_cancel_draft')}
              </Button>
            </div>
          </div>
        </Show>
      </Show>
    </div>
  )
}

function SavingIndicator() {
  return (
    <span role="status" class="inline-flex items-center gap-1">
      <span class={['i-gg:spinner text-sm', motionEnabled() && 'animate-spin']} aria-hidden="true" />
      <span class={motionEnabled() ? 'sr-only' : undefined}>{t('saving')}</span>
    </span>
  )
}

function ReadyButton(props: { actions: DraftSetupActionsState }) {
  const ready = () => props.actions.isCurrentUserReady()
  return (
    <Button
      variant={ready() ? 'secondary' : 'primary'}
      class="min-w-26"
      aria-pressed={ready() ? 'true' : 'false'}
      aria-label={t('lobby_ready')}
      aria-busy={props.actions.pending.ready() ? 'true' : 'false'}
      disabled={props.actions.pending.locked()}
      onClick={props.actions.toggleReady}
    >
      <Show when={props.actions.pending.ready()}>
        <SavingIndicator />
      </Show>
      <Show when={ready() && !props.actions.pending.ready()}>
        <span class="i-ph-check-bold" aria-hidden="true" />
      </Show>
      <Show when={!props.actions.pending.ready() || motionEnabled()}>{t('lobby_ready')}</Show>
    </Button>
  )
}

function GuestActions(props: { actions: DraftSetupActionsState; status: DraftSetupStatusState; icons?: boolean }) {
  const actions = () => props.actions
  const status = () => props.status
  return (
    <div class="flex flex-col gap-2 items-center">
      <Show when={actions().isLobbyMode()}>
        <div class="flex max-w-full flex-wrap gap-3 items-center justify-center">
          <Show when={!actions().pending.leave()} fallback={<span class="w-26" aria-hidden="true" />}>
            <Show when={!status().isCurrentUserSlotted()} fallback={<ReadyButton actions={actions()} />}>
              <Button
                variant="primary"
                class="min-w-32"
                aria-label={t('join_lobby')}
                aria-busy={actions().pending.join() ? 'true' : 'false'}
                disabled={actions().pending.join() || !status().canJoinLobby() || actions().pending.locked()}
                onClick={() => void actions().joinLobby()}
              >
                <Show when={actions().pending.join()} fallback={<ActionIcon show={props.icons} class="i-ph-sign-in" />}>
                  <SavingIndicator />
                </Show>
                <Show when={!actions().pending.join() || motionEnabled()}>{t('join_lobby')}</Show>
              </Button>
            </Show>
          </Show>
          <Show when={status().canLeaveLobby() || actions().pending.leave()}>
            <Button
              variant="secondary"
              class="min-w-32"
              aria-label={t('draft_setup_leave_lobby')}
              aria-busy={actions().pending.leave() ? 'true' : 'false'}
              disabled={actions().pending.leave() || actions().pending.locked()}
              onClick={() => void actions().leaveLobby()}
            >
              <Show when={actions().pending.leave()} fallback={<ActionIcon show={props.icons} class="i-ph-sign-out" />}>
                <SavingIndicator />
              </Show>
              <Show when={!actions().pending.leave() || motionEnabled()}>{t('draft_setup_leave_lobby')}</Show>
            </Button>
          </Show>
        </div>
        <Show when={!status().isCurrentUserSlotted() && !status().canJoinLobby()}>
          <span class="text-sm text-fg-muted">{status().joinLobbyButtonTitle()}</span>
        </Show>
      </Show>
      <span class="text-sm text-fg-subtle">{status().text()}</span>
    </div>
  )
}

function HostLobbyActions(props: { actions: DraftSetupActionsState; icons?: boolean }) {
  const actions = () => props.actions
  // Other requests in flight never disable these buttons: starting or repeating waits for them instead.
  const pending = () => actions().pending.locked()
  return (
    <div class="flex max-w-full flex-wrap gap-3 items-center justify-center">
      <Show when={actions().readyCount().total > 0}>
        <span class="text-sm text-fg-subtle" data-ready-count>
          {t('lobby_ready_count', {
            ready: actions().readyCount().ready,
            total: actions().readyCount().total,
          })}
        </span>
      </Show>
      <Show when={actions().modProblemCount() > 0}>
        <span class="flex gap-1 items-center text-sm text-fg-muted" data-mod-problems>
          <StatusIcon tone="problem" />
          {t('mod_check_host_problems', { count: actions().modProblemCount() })}
        </span>
      </Show>
      <Button
        variant="primary"
        disabled={!actions().canStartLobby() || pending()}
        onClick={() => void actions().startLobbyDraft()}
      >
        <ActionIcon show={props.icons} class="i-ph-play-fill" />
        {t(actions().pending.start() ? 'draft_setup_starting' : 'draft_setup_start')}
      </Button>
      <Show when={actions().repeatDraft()}>
        {repeatDraft => (
          <Button variant="secondary" disabled={pending()} onClick={() => void actions().repeatLobbyDraft()}>
            <ActionIcon
              show={props.icons}
              class={repeatDraft().kind === 'resume' ? 'i-ph-play' : 'i-ph-arrow-counter-clockwise'}
            />
            {t(
              actions().pending.repeat()
                ? 'draft_setup_repeating'
                : repeatDraft().kind === 'resume'
                  ? 'draft_setup_resume'
                  : 'draft_setup_repeat',
            )}
          </Button>
        )}
      </Show>
      <Show when={actions().showRandomizeLobbyAction()}>
        <IconButton
          label={actions().randomizeButtonLabel()}
          tooltip={actions().randomizeButtonLabel()}
          disabled={pending()}
          onClick={() => void actions().randomizeLobby()}
        >
          <span class="i-ph:shuffle-simple-bold text-lg" aria-hidden="true" />
        </IconButton>
      </Show>
      <Show when={actions().showBalanceLobbyAction()}>
        <IconButton
          label={t(
            actions().arrangeTargetLabel() === 'teams' ? 'draft_setup_balance_teams' : 'draft_setup_balance_seats',
          )}
          tooltip={t(
            actions().arrangeTargetLabel() === 'teams' ? 'draft_setup_balance_teams' : 'draft_setup_balance_seats',
          )}
          disabled={pending()}
          onClick={() => void actions().balanceLobby()}
        >
          <span class="i-ph:scales-bold text-lg" aria-hidden="true" />
        </IconButton>
      </Show>
      <Show when={actions().fillTestPlayersAvailable()}>
        <Button variant="quiet" disabled={pending()} onClick={() => void actions().fillTestPlayers()}>
          <ActionIcon show={props.icons} class="i-ph-user-plus" />
          {t('draft_setup_fill_test_players')}
        </Button>
      </Show>
      <Button variant="danger" disabled={pending()} onClick={() => void actions().cancel()}>
        <ActionIcon show={props.icons} class="i-ph-x-circle" />
        {t(actions().pending.cancel() ? 'draft_setup_cancelling' : 'draft_setup_cancel_lobby')}
      </Button>
    </div>
  )
}
