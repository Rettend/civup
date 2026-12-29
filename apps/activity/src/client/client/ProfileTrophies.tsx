import type { PublicTrophy } from '../components/stats/profile-data'
import type { TrophyDraft } from './trophy-form'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { ApiError } from '@civup/utils'
import { Panel } from '../components/stats/Figures'
import { ordinal } from '../components/stats/format'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { IconButton } from '../components/ui/IconButton'
import { TextInput } from '../components/ui/TextInput'
import { activityApiDelete, activityApiPost } from '../lib/activity-request'
import { openExternalLink } from '../platform/external-links'
import { account } from './account'
import { t } from './i18n'
import { locale } from './preferences'
import {
  FIRST_TROPHY_DATE,
  localDate,
  newestFirst,
  TROPHY_EVENT_MAX,
  TROPHY_PLACEMENT_MAX,
  TROPHY_REASON_MAX,
  TROPHY_URL_MAX,
  trophyRequest,
} from './trophy-form'

export function trophyDate(value: number) {
  return new Intl.DateTimeFormat(locale(), { month: 'short', year: 'numeric' }).format(new Date(value))
}

/** Deliberate JSON validation messages from the service, never raw exception text. */
function failureMessage(error: unknown, fallback: string) {
  const data = error instanceof ApiError ? error.data : null
  if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string' && data.error)
    return data.error
  return fallback
}

export function TrophyIcon(props: { placement: number }) {
  return (
    <span
      class="cu-badge cu-trophy"
      data-icon-only
      data-place={props.placement <= 3 ? props.placement : undefined}
      aria-hidden="true"
    >
      <span class="cu-badge-icon i-ph:trophy-fill" />
    </span>
  )
}

export function TrophiesPanel(props: {
  playerId: string
  trophies: readonly PublicTrophy[]
  onAdded: (trophy: PublicTrophy) => void
  onRemoved: (trophyId: string) => void
}) {
  const moderator = () => !!account()?.isModerator
  const rows = createMemo(() => newestFirst(props.trophies))
  const [adding, setAdding] = createSignal(false)
  const [removing, setRemoving] = createSignal<PublicTrophy | null>(null)
  return (
    <Panel
      title={t('profile_trophies')}
      class="cu-trophies"
      actions={
        <Show when={moderator()}>
          <Button variant="secondary" size="sm" class="cu-trophy-add" onClick={() => setAdding(true)}>
            <span class="i-ph:plus-bold" aria-hidden="true" />
            {t('trophy_add')}
          </Button>
        </Show>
      }
      flush
    >
      <Show when={rows().length} fallback={<p class="cu-list-message cu-muted">{t('profile_no_trophies')}</p>}>
        <ul class="cu-compact-list cu-trophy-list" data-moderator={moderator() || undefined}>
          <For each={rows()}>
            {trophy => (
              <li>
                <TrophyIcon placement={trophy.placement} />
                <Show
                  when={trophy.url}
                  fallback={
                    <span class="cu-trophy-event">
                      <span>{trophy.event}</span>
                    </span>
                  }
                >
                  {url => (
                    <a
                      class="cu-trophy-event"
                      href={url()}
                      target="_blank"
                      rel="noopener noreferrer"
                      onClick={event => {
                        event.preventDefault()
                        void openExternalLink(url())
                      }}
                    >
                      <span>{trophy.event}</span>
                      <span class="cu-trophy-link-icon i-ph:arrow-square-out" aria-hidden="true" />
                    </a>
                  )}
                </Show>
                <strong class="cu-trophy-place cu-num">{ordinal(trophy.placement)}</strong>
                <span class="cu-trophy-date cu-muted cu-num">{trophyDate(trophy.awardedAt)}</span>
                <Show when={moderator()}>
                  <IconButton
                    label={t('trophy_remove')}
                    class="cu-trophy-remove"
                    size="sm"
                    side="left"
                    onClick={() => setRemoving(trophy)}
                  >
                    <span class="i-ph:trash" aria-hidden="true" />
                  </IconButton>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
      <Show when={moderator()}>
        <AddTrophyDialog
          open={adding()}
          playerId={props.playerId}
          onClose={() => setAdding(false)}
          onSaved={trophy => {
            setAdding(false)
            props.onAdded(trophy)
          }}
        />
        <RemoveTrophyDialog
          trophy={removing()}
          playerId={props.playerId}
          onClose={() => setRemoving(null)}
          onRemoved={id => {
            setRemoving(null)
            props.onRemoved(id)
          }}
        />
      </Show>
    </Panel>
  )
}

function AddTrophyDialog(props: {
  open: boolean
  playerId: string
  onClose: () => void
  onSaved: (trophy: PublicTrophy) => void
}) {
  const empty = (): TrophyDraft => ({ event: '', placement: '', date: localDate(), url: '' })
  const [draft, setDraft] = createSignal<TrophyDraft>(empty())
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const today = () => localDate()
  const request = createMemo(() => trophyRequest(draft(), today()))
  const update = (field: keyof TrophyDraft) => (event: InputEvent & { currentTarget: HTMLInputElement }) =>
    setDraft(value => ({ ...value, [field]: event.currentTarget.value }))
  const close = () => {
    if (saving()) return
    setDraft(empty())
    setError(null)
    props.onClose()
  }
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    const body = request()
    if (!body || saving()) return
    setSaving(true)
    setError(null)
    try {
      const response = await activityApiPost<{ trophy: PublicTrophy }>(
        `/api/moderation/players/${encodeURIComponent(props.playerId)}/trophies`,
        body,
      )
      setDraft(empty())
      props.onSaved(response.trophy)
    } catch (cause) {
      console.error('Adding a trophy failed', cause)
      setError(failureMessage(cause, t('trophy_save_failed')))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog open={props.open} title={t('trophy_add')} closeLabel={t('close')} onClose={close}>
      <form class="cu-trophy-form" onSubmit={event => void submit(event)}>
        <TextInput
          label={t('trophy_event')}
          maxlength={String(TROPHY_EVENT_MAX)}
          required
          value={draft().event}
          onInput={update('event')}
        />
        <div class="cu-trophy-form-row">
          <TextInput
            label={t('trophy_placement')}
            type="number"
            inputmode="numeric"
            min="1"
            max={String(TROPHY_PLACEMENT_MAX)}
            step="1"
            required
            value={draft().placement}
            onInput={update('placement')}
          />
          <TextInput
            label={t('date')}
            type="date"
            min={FIRST_TROPHY_DATE}
            max={today()}
            required
            value={draft().date}
            onInput={update('date')}
          />
        </div>
        <TextInput
          label={t('trophy_link')}
          type="url"
          maxlength={String(TROPHY_URL_MAX)}
          placeholder="https://"
          value={draft().url}
          onInput={update('url')}
        />
        <Show when={error()}>
          <p class="cu-trophy-form-error" role="alert">
            {error()}
          </p>
        </Show>
        <div class="cu-trophy-form-actions">
          <Button type="submit" variant="primary" disabled={!request() || saving()}>
            {t(saving() ? 'saving' : 'save')}
          </Button>
        </div>
      </form>
    </Dialog>
  )
}

function RemoveTrophyDialog(props: {
  trophy: PublicTrophy | null
  playerId: string
  onClose: () => void
  onRemoved: (trophyId: string) => void
}) {
  const [reason, setReason] = createSignal('')
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal<string | null>(null)
  const valid = () => !!reason().trim() && reason().trim().length <= TROPHY_REASON_MAX
  const close = () => {
    if (saving()) return
    setReason('')
    setError(null)
    props.onClose()
  }
  const submit = async (event: SubmitEvent) => {
    event.preventDefault()
    const trophy = props.trophy
    if (!trophy || !valid() || saving()) return
    setSaving(true)
    setError(null)
    try {
      await activityApiDelete<{ ok: true }>(
        `/api/moderation/players/${encodeURIComponent(props.playerId)}/trophies/${encodeURIComponent(trophy.id)}`,
        { reason: reason().trim() },
      )
      setReason('')
      props.onRemoved(trophy.id)
    } catch (cause) {
      console.error('Removing a trophy failed', cause)
      setError(failureMessage(cause, t('trophy_remove_failed')))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog open={!!props.trophy} title={t('trophy_remove')} closeLabel={t('close')} onClose={close}>
      <Show when={props.trophy}>
        {trophy => (
          <form class="cu-trophy-form" onSubmit={event => void submit(event)}>
            <div class="cu-trophy-summary">
              <TrophyIcon placement={trophy().placement} />
              <strong>{trophy().event}</strong>
              <span class="cu-muted cu-num">
                {ordinal(trophy().placement)} <span class="ml-1">{trophyDate(trophy().awardedAt)}</span>
              </span>
            </div>
            <TextInput
              label={t('change_reason')}
              maxlength={String(TROPHY_REASON_MAX)}
              required
              value={reason()}
              onInput={event => setReason(event.currentTarget.value)}
            />
            <Show when={error()}>
              <p class="cu-trophy-form-error" role="alert">
                {error()}
              </p>
            </Show>
            <div class="cu-trophy-form-actions">
              <Button type="submit" variant="danger" disabled={!valid() || saving()}>
                {t('remove')}
              </Button>
            </div>
          </form>
        )}
      </Show>
    </Dialog>
  )
}
