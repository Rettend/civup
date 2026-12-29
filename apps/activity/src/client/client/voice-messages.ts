import type { MessageKey } from './i18n'

const unavailableCodes = new Set(['sdk_missing', 'sdk_incompatible', 'voice_unavailable', 'voice_forbidden'])

/** Problems the player cannot fix from the voice dock; the dock shows them quietly instead of as an error. */
export function isVoiceUnavailable(code: string | null | undefined): boolean {
  return !!code && unavailableCodes.has(code)
}

export function voiceErrorMessage(
  code: string | null,
  fallback: MessageKey = 'voice_action_failed',
): MessageKey | null {
  if (!code || code === 'voice_changed') return null
  return (
    (
      {
        sdk_missing: 'voice_sdk_missing',
        sdk_incompatible: 'voice_sdk_incompatible',
        voice_timeout: 'voice_connection_timeout',
        sdk_account_mismatch: 'voice_account_mismatch',
        sdk_authorization_required: 'voice_auth_required',
        voice_closed: 'voice_closed',
        voice_removed: 'voice_removed',
        voice_forbidden: 'voice_forbidden',
        voice_rate_limited: 'voice_rate_limited',
        voice_pending: 'voice_cleanup_pending',
        voice_unavailable: 'voice_unavailable',
        sign_in_required: 'voice_sign_in',
        device_failed: 'voice_device_failed',
      } as Record<string, MessageKey>
    )[code] ?? fallback
  )
}
