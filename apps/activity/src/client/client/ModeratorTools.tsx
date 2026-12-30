import type { MatchChangeHistory } from './match-changes'
import { createEffect, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { ApiError } from '@civup/utils'
import { Panel, SkeletonRows } from '../components/stats/Figures'
import { Button } from '../components/ui/Button'
import { Switch } from '../components/ui/Switch'
import { activityApiGet, activityApiPost } from '../lib/activity-request'
import { account } from './account'
import { t } from './i18n'
import { A } from './Link'
import { actionLabel, MatchActions } from './MatchActions'
import { MatchSignIn } from './MatchSignIn'
import { readServerIsNewer } from './public-data'
import '../components/stats/stats.css'

function RecordingReview(props: { matchId: string }) {
  interface Review {
    reviews: { settings_mismatch: number; mismatch: number | null; player_id: string | null }[]
    requests: { turn: number; player_id: string | null }[]
  }
  const [review, setReview] = createSignal<Review | null>(null)
  const [turn, setTurn] = createSignal('')
  const [status, setStatus] = createSignal<'busy' | 'sent' | 'failed' | null>(null)
  const base = () => `/api/games/${encodeURIComponent(props.matchId)}`
  createEffect(
    () => props.matchId,
    () => {
      let current = true
      setReview(null)
      setTurn('')
      setStatus(null)
      void activityApiGet<Review>(`${base()}/analysis-review`)
        .then(value => {
          if (current) setReview(value)
        })
        .catch(error => {
          if (current && (!(error instanceof ApiError) || error.status !== 404)) setStatus('failed')
        })
      return () => {
        current = false
      }
    },
  )
  async function send() {
    const match = props.matchId
    setStatus('busy')
    try {
      await activityApiPost(`${base()}/save-requests/${Number(turn())}`, {})
      if (match === props.matchId) setStatus('sent')
    } catch {
      if (match === props.matchId) setStatus('failed')
    }
  }
  return (
    <>
      <Show when={review()}>
        {value => (
          <>
            <Show when={value().reviews?.some(row => row.mismatch || row.settings_mismatch)}>
              <p role="status">{t('recording_mismatch')}</p>
            </Show>
            <form
              class="moderator-form"
              onSubmit={event => {
                event.preventDefault()
                void send()
              }}
            >
              <label>
                {t('stats_turn')}
                <input
                  type="number"
                  min="1"
                  max="10000"
                  required
                  value={turn()}
                  onInput={event => {
                    setTurn(event.currentTarget.value)
                    setStatus(null)
                  }}
                />
              </label>
              <Button type="submit" variant="secondary" disabled={!turn() || status() === 'busy'}>
                {t('recording_request_save')}
              </Button>
            </form>
            <Show when={status() === 'sent'}>
              <p role="status">{t('recording_save_requested')}</p>
            </Show>
            <For each={value().requests}>
              {row => (
                <Show when={row.player_id}>
                  <p>
                    {t('stats_turn')} {row.turn} <span class="cu-muted ml-1">{row.player_id}</span>
                  </p>
                </Show>
              )}
            </For>
          </>
        )}
      </Show>
      <Show when={status() === 'failed'}>
        <p role="alert">{t('recording_action_failed')}</p>
      </Show>
    </>
  )
}
interface Moderator {
  accountId: string
  name: string | null
  playerId: string | null
}
interface RoleChange {
  id: string
  actorAccountId: string
  targetAccountId: string
  oldRole: string
  newRole: string
  reason: string
  createdAt: number
}

/** Isolated mount for /settings/moderation. Private GET authorization, never cached Discord roles, gates the page. */
export default function ModeratorTools() {
  const [allowed, setAllowed] = createSignal(false)
  const [loading, setLoading] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const [moderators, setModerators] = createSignal<Moderator[]>([])
  const [roles, setRoles] = createSignal<RoleChange[]>([])
  const [audit, setAudit] = createSignal<MatchChangeHistory[]>([])
  const [target, setTarget] = createSignal('')
  const [reason, setReason] = createSignal('')
  const [matchId, setMatchId] = createSignal('')
  const [selectedMatch, setSelectedMatch] = createSignal('')
  const [mutation, setMutation] = createSignal<'idle' | 'saving' | 'saved' | 'review'>('idle')
  let epoch = 0
  let inspection = 0
  let mutationVersion = 0
  const currentActor = () => untrack(() => account()?.accountId)
  async function load() {
    const actor = currentActor()
    if (!actor) return null
    const version = ++epoch
    const owns = () => version === epoch && actor === currentActor()
    setLoading(true)
    setFailed(false)
    try {
      const value = await activityApiGet<{ moderators: Moderator[] }>('/api/moderation/accounts')
      if (!owns()) return null
      setAllowed(true)
      setModerators(value.moderators)
      const [roleChanges, matchChanges] = await Promise.all([
        activityApiGet<{ changes: RoleChange[] }>('/api/moderation/accounts/audit'),
        activityApiGet<{ changes: MatchChangeHistory[] }>('/api/moderation/matches/audit'),
      ])
      if (!owns()) return null
      setRoles(roleChanges.changes)
      setAudit(matchChanges.changes)
      return { actor, version }
    } catch (error) {
      if (!owns()) return null
      setAllowed(false)
      setModerators([])
      setRoles([])
      setAudit([])
      setSelectedMatch('')
      if (!(error instanceof ApiError && (error.status === 401 || error.status === 403))) {
        console.error('Moderator tools failed', error)
        setFailed(true)
      }
      return null
    } finally {
      if (owns()) setLoading(false)
    }
  }
  async function reviewRoles() {
    const actor = currentActor()
    const action = mutationVersion
    const read = await load()
    if (
      read &&
      read.actor === actor &&
      read.version === epoch &&
      actor === currentActor() &&
      action === mutationVersion
    )
      setMutation('idle')
  }
  createEffect(
    () => account()?.accountId,
    actor => {
      epoch++
      mutationVersion++
      setLoading(false)
      setAllowed(false)
      setModerators([])
      setRoles([])
      setAudit([])
      setSelectedMatch('')
      setMatchId('')
      setTarget('')
      setReason('')
      setMutation('idle')
      if (actor) void load()
    },
  )
  onSettled(() => () => {
    epoch++
  })
  async function role(accountId: string, value: 'user' | 'moderator') {
    if (!allowed() || !reason().trim() || mutation() === 'saving' || mutation() === 'review') return
    const version = epoch
    const actor = currentActor()
    const action = ++mutationVersion
    const owns = () => version === epoch && actor === currentActor() && action === mutationVersion
    setMutation('saving')
    try {
      const response = await activityApiPost<{ ok: boolean }>(
        `/api/moderation/accounts/${encodeURIComponent(accountId)}/role`,
        { role: value, reason: reason().trim() },
      )
      if (!owns()) return
      setMutation(response.ok ? 'saved' : 'review')
      if (response.ok) setReason('')
      await load()
    } catch (error) {
      console.error('Moderator role change failed', error)
      if (owns()) {
        setMutation('review')
        await load()
      }
    }
  }
  async function inspect() {
    if (!allowed() || !matchId().trim()) return
    const version = epoch
    const request = ++inspection
    const id = matchId().trim()
    setFailed(false)
    try {
      const value = await activityApiGet<{ changes: MatchChangeHistory[] }>(
        `/api/moderation/matches/${encodeURIComponent(id)}/audit`,
      )
      if (version !== epoch || request !== inspection) return
      setAudit(value.changes)
      setSelectedMatch(id)
    } catch (error) {
      console.error('Private match audit failed', error)
      if (version !== epoch || request !== inspection) return
      setAudit([])
      setSelectedMatch('')
      if (error instanceof ApiError && [401, 403].includes(error.status)) {
        setAllowed(false)
        setModerators([])
        setRoles([])
      } else {
        setFailed(true)
      }
    }
  }
  return (
    <Show when={account()} fallback={<MatchSignIn />}>
      <div class="cu-page moderator-tools">
        <h1>{t('moderator_tools')}</h1>
        <Show when={loading() && !allowed()}>
          <SkeletonRows count={3} height={160} />
        </Show>
        <Show when={failed()}>
          <p role="alert">{t('moderation_failed')}</p>
        </Show>
        <Show when={mutation() === 'review' && (allowed() || failed())}>
          <div class="client-notice">
            <p role="alert">{t('role_review')}</p>
            <Button variant="secondary" disabled={loading()} onClick={() => void reviewRoles()}>
              <span class="i-ph-arrow-clockwise" aria-hidden="true" />
              {t('review_latest_roles')}
            </Button>
          </div>
        </Show>
        <Show
          when={allowed()}
          fallback={
            <Show when={!loading() && !failed()}>
              <p>{t('moderator_only')}</p>
            </Show>
          }
        >
          <ActivityFeaturesSwitch />
          <Panel title={t('moderators')}>
            <label>
              {t('change_reason')}
              <textarea value={reason()} maxlength="1000" onInput={event => setReason(event.currentTarget.value)} />
            </label>
            <Show when={mutation() === 'saved'}>
              <p role="status">{t('role_saved')}</p>
            </Show>
            <ul class="moderator-list">
              <For each={moderators()}>
                {moderator => (
                  <li>
                    <Show when={moderator.playerId} fallback={<span>{moderator.name ?? moderator.accountId}</span>}>
                      {id => <A href={`/p/${encodeURIComponent(id())}`}>{moderator.name ?? id()}</A>}
                    </Show>
                    <Button
                      variant="danger"
                      disabled={
                        !reason().trim() ||
                        mutation() === 'saving' ||
                        mutation() === 'review' ||
                        moderator.accountId === account()?.accountId
                      }
                      onClick={() => void role(moderator.accountId, 'user')}
                    >
                      <span class="i-ph-user-minus" aria-hidden="true" />
                      {t('remove_moderator')}
                    </Button>
                  </li>
                )}
              </For>
            </ul>
            <form
              class="moderator-form"
              onSubmit={event => {
                event.preventDefault()
                if (target().trim()) void role(target().trim(), 'moderator')
              }}
            >
              <label>
                {t('account_id')}
                <input value={target()} onInput={event => setTarget(event.currentTarget.value)} />
              </label>
              <Button
                type="submit"
                variant="secondary"
                disabled={!target().trim() || !reason().trim() || mutation() === 'saving' || mutation() === 'review'}
              >
                <span class="i-ph-user-plus" aria-hidden="true" />
                {t('grant_moderator')}
              </Button>
            </form>
          </Panel>
          <Panel title={t('private_match_audit')}>
            <p class="cu-muted">{t('private_audit_notice')}</p>
            <form
              class="moderator-form"
              onSubmit={event => {
                event.preventDefault()
                void inspect()
              }}
            >
              <label>
                {t('match')}
                <input value={matchId()} onInput={event => setMatchId(event.currentTarget.value)} />
              </label>
              <Button type="submit" variant="secondary">
                <span class="i-ph-magnifying-glass" aria-hidden="true" />
                {t('inspect_match')}
              </Button>
            </form>
            <Show when={audit().length}>
              <ul class="moderator-log">
                <For each={audit()}>
                  {change => (
                    <li>
                      <strong>
                        {change.matchId} #{change.revision}, {t(actionLabel(change.action))}
                      </strong>
                      <p class="cu-muted">
                        <Show when={change.actorId}>{actorId => <span class="mr-2">{actorId()}</span>}</Show>
                        {new Date(change.acceptedAt).toLocaleString()},{' '}
                        {t(change.appliedAt ? 'change_applied' : 'change_pending')}
                      </p>
                      <p>{change.reason}</p>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
            <Show when={selectedMatch()}>
              {id => (
                <>
                  <MatchActions matchId={id()} onApplied={() => void inspect()} />
                  <RecordingReview matchId={id()} />
                </>
              )}
            </Show>
          </Panel>
          <Panel title={t('moderator_role_history')} flush>
            <ul class="moderator-log">
              <For each={roles()}>
                {change => (
                  <li>
                    <strong>
                      {change.targetAccountId}, {t(change.oldRole === 'moderator' ? 'role_moderator' : 'role_user')} →{' '}
                      {t(change.newRole === 'moderator' ? 'role_moderator' : 'role_user')}
                    </strong>
                    <p class="cu-muted">
                      {change.actorAccountId} <span class="ml-1">{new Date(change.createdAt).toLocaleString()}</span>
                    </p>
                    <p>{change.reason}</p>
                  </li>
                )}
              </For>
            </ul>
          </Panel>
        </Show>
      </div>
    </Show>
  )
}

function ActivityFeaturesSwitch() {
  const endpoint = '/api/moderation/activity-features'
  // An older server has the setting too, so only one known to be newer gets the switch.
  const [newer, setNewer] = createSignal<boolean>()
  const [enabled, setEnabled] = createSignal<boolean>()
  const [saving, setSaving] = createSignal(false)
  const [errorMessage, setErrorMessage] = createSignal<
    'activity_features_load_failed' | 'activity_features_save_failed'
  >()
  let active = true
  const lifetime = new AbortController()
  async function load() {
    setErrorMessage(undefined)
    try {
      const supported = await readServerIsNewer(lifetime.signal)
      if (!active) return
      setNewer(supported)
      if (supported === undefined) setErrorMessage('activity_features_load_failed')
      if (!supported) return
      const value = await activityApiGet<{ enabled: boolean }>(endpoint)
      if (active) setEnabled(value.enabled)
    } catch (error) {
      console.error('Could not read the Activity features setting', error)
      if (active) setErrorMessage('activity_features_load_failed')
    }
  }
  onSettled(() => {
    void load()
    return () => {
      active = false
      lifetime.abort()
    }
  })

  async function save(next: boolean) {
    setSaving(true)
    setErrorMessage(undefined)
    try {
      const value = await activityApiPost<{ enabled: boolean }>(endpoint, { enabled: next })
      if (active) setEnabled(value.enabled)
    } catch (error) {
      console.error('Could not save the Activity features setting', error)
      if (active) setErrorMessage('activity_features_save_failed')
    } finally {
      if (active) setSaving(false)
    }
  }

  return (
    <Show when={newer() || errorMessage()}>
      <Panel>
        <Show when={newer()}>
          <Switch
            label={t('activity_features_label')}
            checked={enabled()}
            disabled={enabled() === undefined || saving()}
            onChange={next => void save(next)}
          />
        </Show>
        <Show when={errorMessage()}>
          {message => (
            <>
              <p role="alert">{t(message())}</p>
              <Show when={message() === 'activity_features_load_failed'}>
                <Button variant="secondary" onClick={() => void load()}>
                  {t('retry')}
                </Button>
              </Show>
            </>
          )}
        </Show>
      </Panel>
    </Show>
  )
}
