import type { CompanionFailure } from '../platform/companion'
import type { MessageKey } from './i18n'
import { createSignal, For, Show } from 'solid-js'
import { ApiError } from '@civup/utils'
import { activityApiPost } from '../lib/activity-request'
import { companionError, companionState } from '../platform/companion'
import { t } from './i18n'

// The server's own words once it has turned uploads off; null when it takes them.
const [uploadsOff, setUploadsOff] = createSignal<string | null>()
let asked = false

/**
 * The app reports every refused upload as too large. A server with uploads off turns any upload request away before
 * reading it, so an empty one for no match tells the two apart.
 */
async function askWhetherUploadsAreOff() {
  if (asked) return
  asked = true
  try {
    await activityApiPost('/api/games/upload-check/attempts/upload-check/uploads', {})
    setUploadsOff(null)
  } catch (error) {
    const refused = error instanceof ApiError && (error.data as { code?: string } | null)?.code === 'uploads_disabled'
    setUploadsOff(refused ? error.message : null)
    // Without an answer, ask again next time.
    if (!(error instanceof ApiError)) asked = false
  }
}

/** The message for a game or upload error code. */
export function companionText(error: string | CompanionFailure | null | undefined): string {
  const code = typeof error === 'string' ? error : error?.code
  if (typeof error === 'object' && error?.code === 'save_damaged' && error.turns?.length) {
    return t(error.turns.length === 1 ? 'save_damaged_turn' : 'save_damaged_turns', { turns: error.turns.join(', ') })
  }
  if (code === 'archive_not_ready') return 'CivUp is still sorting your games. Try again in a moment.'
  if (code !== 'upload_limit') return t(companionMessage(code))
  void askWhetherUploadsAreOff()
  const refusal = uploadsOff()
  // Nothing until the server has answered, so the wrong reason never shows.
  return refusal === undefined ? '' : (refusal ?? t('recording_upload_limit'))
}

export function companionMessage(code: string | null | undefined): MessageKey {
  switch (code) {
    case 'old_copy_differs':
    case 'archive_preview_failed':
    case 'save_damaged':
    case 'log_damaged':
    case 'capture_options_failed':
    case 'capture_close_game':
      return code
    case 'automatic_result_recovery':
      return 'recording_result_recovery'
    case 'recording_confirmation_required':
      return 'recording_confirmation_required'
    case 'manual_select_again':
      return 'recording_select_again'
    case 'export_cancelled':
    case 'evidence_cancelled':
      return 'recording_export_cancelled'
    case 'evidence_busy':
      return 'recording_history_retained'
    case 'evidence_invalid':
    case 'evidence_conflict':
      return 'recording_history_invalid'
    case 'evidence_missing':
      return 'recording_missing'
    case 'recording_pinned':
      return 'recording_pinned'
    case 'upload_paused':
      return 'recording_upload_paused'
    case 'upload_unknown_status':
      return 'recording_recovery_unknown'
    case 'upload_start_new':
      return 'recording_recovery_closed'
    case 'upload_stop_first':
      return 'recording_stop_first'
    case 'upload_completed_unlinked':
      return 'recording_completed_unlinked'
    case 'upload_storage_full':
      return 'recording_upload_storage_full'
    case 'bridge_select_game':
      return 'bridge_select_game'
    case 'bridge_game_closed':
      return 'bridge_game_closed'
    case 'bridge_pending':
      return 'bridge_waiting'
    case 'bridge_not_editable':
      return 'bridge_not_editable'
    case 'bridge_unavailable':
    case 'bridge_failed':
      return 'integration_bridge_unavailable'
    case 'lobby_unavailable':
      return 'lobby_unavailable'
    case 'lobby_changed':
      return 'lobby_changed'
    case 'bridge_no_settings':
      return 'bridge_no_settings'
    case 'request_unavailable':
      return 'service_unavailable'
    case 'sign_in_required':
    case 'account_changed':
      return 'recording_sign_in'
    case 'association_required':
    case 'association_changed':
      return 'recording_match_required'
    case 'upload_limit':
      return 'recording_upload_limit'
    case 'archive_missing':
      return 'archive_missing'
    case 'storage_full':
      return 'recording_storage_full'
    case 'recording_missing':
    case 'recording_changed':
      return 'recording_missing'
    case 'game_not_completed':
      return 'recording_game_not_completed'
    case 'no_uploads':
      return 'recording_no_uploads'
    case 'bundle_incomplete':
      return 'recording_bundle_incomplete'
    case 'upload_recovery_required':
      return 'recording_upload_recovery'
    case 'upload_cancelled':
      return 'recording_upload_paused'
    case 'component_busy':
    case 'recorder_busy':
    case 'upload_busy':
      return 'recording_busy'
    case 'component_game_running':
      return 'component_close_game'
    case 'component_recovery_required':
      return 'component_recovery_required'
    case 'component_game_path_required':
    case 'component_invalid_game_path':
      return 'component_choose_game'
    case 'component_consent_required':
      return 'component_originals_notice'
    case 'component_permission_denied':
      return 'component_permission_denied'
    case 'component_installation_changed':
    case 'component_installation_invalid':
      return 'component_files_changed'
    case 'component_release_check_required':
    case 'component_release_selection_changed':
      return 'component_check_again'
    default:
      return 'recording_action_failed'
  }
}
/** Errors from the player's own actions and from the game connection, each message once. */
export function GameFeedback() {
  const messages = () => [
    ...new Set(
      [companionError(), companionState()?.game?.error?.code].flatMap(code => (code ? [companionText(code)] : [])),
    ),
  ]
  return <For each={messages().filter(Boolean)}>{message => <p role="alert">{message}</p>}</For>
}
export function CompanionFeedback() {
  return <Show when={companionError()}>{code => <p role="alert">{companionText(code())}</p>}</Show>
}
