import type { RecordingSetupScope, RecordingSlotHint, RecordingApprovalFollowUp } from './game-recording-setup'
import type { AssociatedGameCaptureContext } from '@civup/session/game-archive'
import { createEffect, createSignal, For, onSettled, Show } from 'solid-js'
import { SkeletonRows } from '~/client/components/stats/Figures'
import { Button } from '~/client/components/ui/Button'
import { Dropdown } from '~/client/components/ui/Dropdown'
import { activityApiGet, activityApiPost } from '../lib/activity-request'
import { recordedSeatLeaders } from '../platform/companion'
import { completeRecordingSlots, createGameRecordingSetupController } from './game-recording-setup'
import { t } from './i18n'

export interface GameRecordingSetupProps extends RecordingSetupScope {
  /** Display-only observations from a fresh, explicitly selected game connection. Never verified identity. */
  observedSlots?: RecordingSlotHint[]
  /** Runs only after an explicit approval/retry and matching authenticated context, never on discovery. */
  onApproved?: (context: AssociatedGameCaptureContext) => void | Promise<void>
  /** Capture native authority at the explicit click, before journal/HTTP awaits. */
  prepareApproval?: () => Promise<RecordingApprovalFollowUp | undefined>
  /** The dialog around it already has the title. */
  inDialog?: boolean
}

export function GameRecordingSetup(props: GameRecordingSetupProps) {
  const setup = createGameRecordingSetupController(
    { get: activityApiGet, post: activityApiPost },
    {
      onApproved: value => props.onApproved?.(value),
      prepareApproval: () => props.prepareApproval?.() ?? Promise.resolve(undefined),
      seatLeaders: recordedSeatLeaders,
    },
  )
  const [mapping, setMapping] = createSignal<Record<string, string>>({})
  const [editing, setEditing] = createSignal(false)
  const participant = () => !!props.currentPlayerId && props.roster.some(p => p.playerId === props.currentPlayerId)
  const host = () => participant() && props.currentPlayerId === props.hostId
  const form = () => host() && (setup.context()?.status === 'awaiting-host' || editing())
  const slots = () =>
    props.roster.map(p => ({
      playerId: p.playerId,
      slot: mapping()[p.playerId] === undefined || mapping()[p.playerId] === '' ? NaN : Number(mapping()[p.playerId]),
    }))
  const name = (id: string) => props.roster.find(p => p.playerId === id)?.displayName ?? id
  const hint = (slot: number) => props.observedSlots?.slice(0, 62).find(value => value.slot === slot)
  const slotLabel = (slot: number) => {
    const value = hint(slot)
    return [
      `${t('recording_slot')} ${slot}`,
      value?.leader?.slice(0, 100),
      value?.team != null && value.team >= 0 ? `${t('recording_game_team')} ${value.team}` : null,
      value?.human === true ? t('recording_human') : value?.human === false ? t('recording_computer') : null,
    ]
      .filter(Boolean)
      .join(', ')
  }
  createEffect(
    () => ({
      sessionId: props.sessionId,
      hostId: props.hostId,
      version: props.version,
      phase: props.phase,
      roster: props.roster.map(player => ({ ...player })),
      currentPlayerId: props.currentPlayerId,
      accountId: props.accountId,
    }),
    value => {
      setMapping({})
      setEditing(false)
      void setup.bind(value)
    },
  )
  createEffect(
    () => setup.context(),
    value => {
      setMapping(
        value?.status === 'associated' ? Object.fromEntries(value.slots.map(p => [p.playerId, String(p.slot)])) : {},
      )
      setEditing(false)
    },
  )
  onSettled(() => () => setup.dispose())
  return (
    <Show when={participant() && props.phase === 'active'}>
      <section class="match-settings" aria-label={t(props.inDialog ? 'recording' : 'recording_setup')}>
        <Show when={!props.inDialog}>
          <div class="client-section-heading">
            <h2>{t('recording_setup')}</h2>
          </div>
        </Show>
        <p class="client-muted">{t('recording_optional')}</p>
        <Show when={setup.loading()}>
          <SkeletonRows count={2} height={36} />
        </Show>
        <Show when={setup.loadFailed()}>
          <p role="alert">{t('recording_load_failed')}</p>
        </Show>
        <Show when={setup.storageFailed() && !setup.storageUnavailable()}>
          <p role="alert">{t('recording_storage_failed')}</p>
        </Show>
        <Show when={setup.storageUnavailable()}>
          <p role="alert">{t('recording_storage_unavailable')}</p>
        </Show>
        <Show when={setup.callbackFailed()}>
          <p role="alert">{t('recording_followup_failed')}</p>
        </Show>
        <Show when={setup.context()?.status === 'associated'}>
          <p role="status">{t('recording_confirmed')}</p>
          <Show when={!form()}>
            <ul>
              <For
                each={
                  setup.context()?.status === 'associated'
                    ? (setup.context() as AssociatedGameCaptureContext).slots
                    : []
                }
              >
                {player => (
                  <li>
                    {name(player.playerId)} — {t('recording_slot')} {player.slot}
                  </li>
                )}
              </For>
            </ul>
            <Show when={host() && setup.canEdit()}>
              <Button type="button" variant="secondary" onClick={() => setEditing(true)}>
                {t('recording_change')}
              </Button>
            </Show>
          </Show>
        </Show>
        <Show when={setup.context()?.status === 'awaiting-host' && !host()}>
          <p role="status">{t('recording_waiting')}</p>
        </Show>
        <Show when={setup.context()?.status === 'unavailable'}>
          <p>{t('recording_unavailable')}</p>
        </Show>
        <Show when={setup.status() === 'retry' || setup.status() === 'review'}>
          <p role="status">{t(setup.status() === 'retry' ? 'recording_uncertain' : 'recording_review_needed')}</p>
          <ul>
            <For each={setup.pendingBody()?.slots ?? []}>
              {player => (
                <li>
                  {setup.pendingPlayers().find(value => value.playerId === player.playerId)?.displayName ??
                    name(player.playerId)}{' '}
                  — {t('recording_slot')} {player.slot}
                </li>
              )}
            </For>
          </ul>
          <Show when={host()}>
            <Button
              type="button"
              variant="secondary"
              disabled={setup.busy() || setup.loading()}
              onClick={() => void (setup.status() === 'retry' ? setup.retry() : setup.review())}
            >
              {t(
                setup.busy()
                  ? 'recording_confirming'
                  : setup.status() === 'retry'
                    ? 'recording_retry'
                    : 'recording_review',
              )}
            </Button>
          </Show>
        </Show>
        <Show when={form() && !setup.pendingBody()}>
          <p>{t('recording_choose')}</p>
          <Show when={!!props.observedSlots?.length}>
            <p class="client-muted">{t('recording_hints')}</p>
          </Show>
          <fieldset disabled={!setup.canEdit()}>
            <div class="match-settings-grid">
              <For each={props.roster}>
                {player => (
                  <div class="flex flex-col gap-1.5">
                    <Show when={player.team !== null}>
                      <span class="client-muted">
                        {t('recording_match_team')} {player.team! + 1}
                      </span>
                    </Show>
                    <Dropdown
                      label={player.displayName}
                      ariaLabel={`${player.displayName} — ${t('recording_slot')}`}
                      disabled={!setup.canEdit()}
                      value={mapping()[player.playerId] ?? ''}
                      options={[
                        { value: '', label: t('recording_choose_slot') },
                        ...Array.from({ length: 62 }, (_, slot) => ({ value: String(slot), label: slotLabel(slot) })),
                      ]}
                      onChange={slot => setMapping(value => ({ ...value, [player.playerId]: slot }))}
                    />
                  </div>
                )}
              </For>
            </div>
            <p class="client-muted">{t('recording_unique')}</p>
            <Button
              type="button"
              variant="secondary"
              disabled={!setup.canEdit() || !completeRecordingSlots(props.roster, slots())}
              onClick={() => void setup.submit(slots())}
            >
              {t(setup.busy() ? 'recording_confirming' : 'recording_confirm')}
            </Button>
            <Show when={editing()}>
              <Button type="button" variant="quiet" onClick={() => setEditing(false)}>
                {t('cancel')}
              </Button>
            </Show>
          </fieldset>
        </Show>
        <Button
          type="button"
          variant="quiet"
          disabled={setup.loading() || setup.busy()}
          onClick={() => void setup.load()}
        >
          {t('refresh')}
        </Button>
        <Button type="button" variant="quiet" onClick={() => setup.openRecovery()}>
          {t('recording_saved_review')}
        </Button>
        <Show when={setup.recoveryOpen()}>
          <h3>{t('recording_saved_title')}</h3>
          <p class="client-muted">{t('recording_saved_notice')}</p>
          <Show when={setup.recoveryFailed()}>
            <p role="alert">{t('recording_saved_failed')}</p>
          </Show>
          <Show when={setup.foreignConfirmations()}>
            <p>{t('recording_saved_foreign')}</p>
          </Show>
          <Show when={!setup.earlierConfirmations().length && !setup.recoveryFailed()}>
            <p>{t('recording_saved_empty')}</p>
          </Show>
          <ul aria-live="polite">
            <For each={setup.earlierConfirmations()}>
              {entry => (
                <li>
                  <p>{entry.players.map(player => player.displayName).join(', ')}</p>
                  <Show
                    when={entry.state !== 'checking' && entry.state !== 'removing'}
                    fallback={<SkeletonRows count={1} height={20} />}
                  >
                    <p>
                      {t(
                        entry.state === 'active'
                          ? 'recording_saved_active'
                          : entry.state === 'retired'
                            ? 'recording_saved_retired'
                            : entry.state === 'unknown'
                              ? 'recording_saved_unknown'
                              : 'recording_saved_unchecked',
                      )}
                    </p>
                  </Show>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={entry.state === 'checking' || entry.state === 'removing'}
                    onClick={() => void setup.checkEarlier(entry.key)}
                  >
                    {t('recording_saved_check')}
                  </Button>
                  <Show when={entry.state === 'retired' || entry.state === 'unknown'}>
                    <Button
                      type="button"
                      variant="danger"
                      disabled={setup.busy()}
                      onClick={() => void setup.retireEarlier(entry.key)}
                    >
                      {t('recording_saved_remove')}
                    </Button>
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
    </Show>
  )
}
