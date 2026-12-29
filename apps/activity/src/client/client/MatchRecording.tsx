import type { MessageKey } from './i18n'
import { createEffect, createMemo, createSignal, Show } from 'solid-js'
import { Button } from '../components/ui/Button'
import { Tooltip } from '../components/ui/Tooltip'
import { unmatchedRecording } from '../platform/automatic-recording'
import { companion, companionBusy, companionState, gameCommandIntent } from '../platform/companion'
import { GameFeedback } from './CompanionFeedback'
import { t } from './i18n'
import { livePace } from './pace/live-pace'

const RESULTS: Record<'pending' | 'accepted' | 'completed' | 'manual', MessageKey> = {
  pending: 'recording_result_pending',
  accepted: 'recording_result_accepted',
  completed: 'recording_result_completed',
  manual: 'recording_result_manual',
}

const LATE_MS = 10_000

/** Whether this match is being played in Civ on this computer, rather than still being set up. */
export function matchInCiv(sessionId: string, startedAt: number): boolean {
  const state = companionState()
  if (!state || state.game.lobbyAvailable) return false
  const { connected, phase } = state.game
  if (connected && (phase === 'loading' || phase === 'game')) return true
  if ((connected && phase === 'left') || state.captureOptions?.running !== true) return false
  if (state.association?.sessionId === sessionId) return true
  const pace = livePace()
  return pace?.status === 'ready' && (pace.updatedAt ?? 0) > startedAt
}

export function RecordingMark(props: { sessionId: string }) {
  return (
    <Show when={companionState()?.status?.recording && companionState()?.association?.sessionId === props.sessionId}>
      <Tooltip content={t('recording_active')}>
        {trigger => (
          <span
            {...trigger}
            class="match-recording-mark i-ph:record-fill"
            role="img"
            tabindex="0"
            aria-label={t('recording_active')}
          />
        )}
      </Tooltip>
    </Show>
  )
}

/** Only what the player needs to know or do; empty while everything runs by itself. */
export function MatchGameNotes(props: { sessionId: string; host: boolean; onConfirmPlayers: () => void }) {
  const game = () => companionState()?.game
  const linked = () => (gameCommandIntent(props.sessionId) ? game() : undefined)
  const automaticResult = () => {
    const result = game()?.automaticResult
    return result?.sessionId === props.sessionId ? result : null
  }
  const capture = () => companionState()?.captureOptions
  const waiting = createMemo(() => !!linked()?.connected && !!linked()?.pending && !linked()?.lobbyAvailable)
  const [late, setLate] = createSignal(false)
  createEffect(waiting, value => {
    setLate(false)
    if (!value) return
    const timer = setTimeout(() => setLate(true), LATE_MS)
    return () => clearTimeout(timer)
  })
  return (
    <section class="match-game-notes">
      <Show when={linked()?.paused}>
        <p role="status">{t('bridge_paused')}</p>
      </Show>
      <Show when={waiting() && late()}>
        <div class="match-game-note">
          <span role="status">{t('bridge_waiting')}</span>
          <Button
            variant="secondary"
            size="sm"
            disabled={companionBusy()}
            onClick={() => void companion.game({ kind: 'retry' }, gameCommandIntent(props.sessionId))}
          >
            {t('retry')}
          </Button>
        </div>
      </Show>
      <Show when={automaticResult()}>{result => <p role="status">{t(RESULTS[result().state])}</p>}</Show>
      <Show when={linked()?.completeResults && !automaticResult()}>
        <p role="status">{t('bridge_manual_result')}</p>
      </Show>
      <Show when={capture()?.logging === false}>
        <div class="match-game-note">
          <span role="status">{t(capture()?.running === false ? 'capture_logging_off' : 'capture_logging_close')}</span>
          <Show when={capture()?.running === false}>
            <Button
              variant="secondary"
              size="sm"
              disabled={companionBusy()}
              onClick={() => void companion.enableCapture()}
            >
              {t('mod_check_turn_on')}
            </Button>
          </Show>
        </div>
      </Show>
      <Show when={props.host && unmatchedRecording() === props.sessionId}>
        <div class="match-game-note">
          <span role="status">{t('recording_unmatched')}</span>
          <Button variant="secondary" size="sm" onClick={() => props.onConfirmPlayers()}>
            {t('recording_confirm')}
          </Button>
        </div>
      </Show>
      <GameFeedback />
    </section>
  )
}

/** Linking by hand, for a game the app did not link or should stop following. */
export function GameLinkActions(props: { sessionId: string }) {
  const selected = () => gameCommandIntent(props.sessionId)
  const game = () => (selected() ? companionState()?.game : undefined)
  const busy = () => companionBusy() || !!game()?.pending
  return (
    <Show when={game()?.connected}>
      <Show
        when={game()?.bound}
        fallback={
          <Button
            variant="secondary"
            disabled={busy() || (game()?.paired && !game()?.owned)}
            onClick={() => void companion.game({ kind: game()?.owned ? 'bind_attempt' : 'pair' }, selected())}
          >
            {t('bridge_pair')}
          </Button>
        }
      >
        <Show when={game()?.owned}>
          <Button variant="quiet" disabled={busy()} onClick={() => void companion.game({ kind: 'unpair' }, selected())}>
            {t('bridge_unpair')}
          </Button>
        </Show>
      </Show>
    </Show>
  )
}
