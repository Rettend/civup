import type { VoiceRuntime } from './voice-runtime'
import { Show } from 'solid-js'
import { Button } from '~/client/components/ui/Button'
import { IconButton } from '~/client/components/ui/IconButton'
import { SkeletonRows } from '../components/stats/Figures'
import { isDesktop } from '../platform/desktop-platform'
import { account } from './account'
import { t } from './i18n'
import { isVoiceUnavailable, voiceErrorMessage } from './voice-messages'

function voiceBusy(voice: VoiceRuntime | null | undefined) {
  return (
    voice?.connecting() ||
    (!voice?.errorCode() && ['authorizing', 'connecting'].includes(voice?.snapshot()?.status ?? ''))
  )
}

export function voiceProblemCode(voice: VoiceRuntime | null | undefined): string | null {
  return (
    voice?.errorCode() ??
    (voiceBusy(voice) ? null : voice?.snapshot()?.errorCode) ??
    voice?.snapshot()?.unavailableReason ??
    null
  )
}

export function VoiceConnection(props: {
  voice: VoiceRuntime | null | undefined
  manage?: boolean
  join?: boolean
  compact?: boolean
}) {
  const busy = () => voiceBusy(props.voice)
  const error = () => {
    const code = voiceProblemCode(props.voice)
    // The dock shows these on its voice button instead.
    if (props.compact && isVoiceUnavailable(code)) return null
    return voiceErrorMessage(
      code,
      props.voice?.snapshot()?.status === 'ready' ? 'voice_action_failed' : 'voice_connection_failed',
    )
  }
  return (
    <div class="voice-connection">
      <Show when={!props.compact}>
        <Show when={isDesktop()} fallback={<p class="client-muted">{t('voice_desktop_only')}</p>}>
          <Show when={account()} fallback={<p>{t('voice_sign_in')}</p>}>
            <Show
              when={props.voice?.snapshot()?.available}
              fallback={
                <Show when={!error() && !props.voice?.discord?.failed()}>
                  <Show
                    when={props.voice?.snapshot()}
                    fallback={<SkeletonRows count={props.manage ? 8 : 1} height={props.manage ? 40 : 20} />}
                  >
                    <p class="client-muted">{t('voice_unavailable')}</p>
                  </Show>
                </Show>
              }
            >
              <Show when={props.manage}>
                <p role="status">
                  {t(
                    props.voice?.snapshot()?.status === 'ready'
                      ? 'voice_discord_ready'
                      : props.voice?.snapshot()?.status === 'authorizing'
                        ? 'voice_discord_authorizing'
                        : busy()
                          ? 'voice_discord_connecting'
                          : props.voice?.snapshot()?.status === 'disabled'
                            ? 'voice_discord_disconnected'
                            : 'voice_unknown',
                  )}
                </p>
              </Show>
              <Show
                when={
                  props.voice?.snapshot()?.status === 'ready' &&
                  !props.voice?.snapshot()?.capabilities.voice &&
                  !error()
                }
              >
                <p class="client-muted">{t('voice_unavailable')}</p>
              </Show>
              <div class="voice-room-links">
                <Show
                  when={
                    !props.manage &&
                    !props.join &&
                    (props.voice?.snapshot()?.status === 'disabled' ||
                      props.voice?.snapshot()?.status === 'error' ||
                      busy())
                  }
                >
                  <Button
                    variant="secondary"
                    size="sm"
                    id="voice-connect"
                    disabled={props.voice?.pending() || busy()}
                    onClick={() => {
                      const voice = props.voice
                      if (voice) void voice.connect(voice.snapshot())
                    }}
                  >
                    {t(busy() ? 'voice_discord_connecting' : 'voice_enable_discord')}
                  </Button>
                </Show>
                <Show
                  when={
                    !props.manage &&
                    !props.join &&
                    (busy() || ['authorizing', 'connecting'].includes(props.voice?.snapshot()?.status ?? ''))
                  }
                >
                  <Button
                    variant="quiet"
                    size="sm"
                    onClick={() => {
                      const voice = props.voice
                      if (voice) void voice.act({ type: 'disconnect' }, voice.snapshot())
                    }}
                  >
                    {t('cancel')}
                  </Button>
                </Show>
                <Show
                  when={
                    props.manage &&
                    props.voice?.snapshot()?.status !== 'disabled' &&
                    props.voice?.snapshot()?.status !== 'stopping'
                  }
                >
                  <Button
                    variant="danger"
                    size="sm"
                    onClick={() => {
                      const voice = props.voice
                      if (voice) void voice.act({ type: 'disconnect' }, voice.snapshot())
                    }}
                  >
                    {t('voice_disconnect_discord')}
                  </Button>
                </Show>
              </div>
            </Show>
          </Show>
        </Show>
      </Show>
      <Show when={error()}>{message => <p role="alert">{t(message())}</p>}</Show>
      <Show when={props.voice?.discord?.failed()}>
        <p role="alert">{t('voice_status_failed')}</p>
        <Show when={!props.manage}>
          <Show
            when={props.compact}
            fallback={
              <Button
                variant="quiet"
                size="sm"
                onClick={() => {
                  void props.voice?.discord?.refresh()
                }}
              >
                {t('refresh')}
              </Button>
            }
          >
            <IconButton label={t('refresh')} size="sm" onClick={() => void props.voice?.discord?.refresh()}>
              <span class="i-ph:arrow-clockwise" aria-hidden="true" />
            </IconButton>
          </Show>
        </Show>
      </Show>
    </div>
  )
}
