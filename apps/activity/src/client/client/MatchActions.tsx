import type { MatchStateSnapshot } from '../stores/connection-store'
import type { MatchChangeAction, MatchChangeControls, MatchChangeHistory, MatchChangeSnapshot } from './match-changes'
import type { MatchHeaderParts } from './MatchPage'
import type { JSX } from '@solidjs/web'
import type { Accessor } from 'solid-js'
import { createEffect, createMemo, createSignal, createUniqueId, For, onSettled, Show, untrack } from 'solid-js'
import { factions, getLeaders } from '@civup/game'
import { LeaderListItem } from '../components/draft/LeaderCard'
import { SkeletonRows } from '../components/stats/Figures'
import { exactDate, shortDate } from '../components/stats/format'
import { Button } from '../components/ui/Button'
import { Dialog } from '../components/ui/Dialog'
import { Menu } from '../components/ui/Menu'
import { activityApiGet, activityApiPost } from '../lib/activity-request'
import { playerIdFromProfile, resultChoices, serializeResultChoices } from '../lib/result-placements'
import { isEmbedded } from '../platform/desktop-platform'
import { userId } from '../stores/user-store'
import { account } from './account'
import { t } from './i18n'
import { A } from './Link'
import { createMatchChangesController } from './match-changes'

type ChangeKind = MatchChangeAction['action']
export interface MatchActionPlayer {
  playerId: string
  displayName: string
}
export interface MatchActionsProps {
  matchId: string
  /** Canonical version/phase from the owning page's existing connection. No polling. */
  refreshKey?: string | number
  identityPlayerId?: string | null
  identityAccountId?: string | null
  players?: readonly MatchActionPlayer[]
  onApplied?: () => void
  /**
   * Completed results: renders the page header with a "…" menu of permitted changes and a one-line
   * note when the result changed. The change form and the change history open in dialogs.
   */
  header?: (parts: MatchHeaderParts) => JSX.Element
  /** Reuse this panel's accepted private reads, never a second state request. */
  renderSnapshot?: (value: Accessor<MatchActionsSnapshot>) => JSX.Element
}

export interface MatchActionsSnapshot {
  controls: MatchChangeControls
  snapshot: MatchChangeSnapshot
}

function draftMetadata(snapshot: MatchStateSnapshot | null): {
  leaderDataVersion?: string
  redDeath?: boolean
  permanentAlly?: boolean
  state?: { seats?: MatchActionPlayer[] }
} {
  try {
    const source = (snapshot?.match as { draftData?: string } | undefined)?.draftData
    const value = source ? JSON.parse(source) : null
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

/** Mount by persisted matchId. Anonymous public pages issue no private requests. */
export function MatchActions(props: MatchActionsProps) {
  const disclosureId = createUniqueId()
  const changes = createMatchChangesController({ get: activityApiGet, post: activityApiPost })
  const dialogs = () => !!props.header
  const [historyOpen, setHistoryOpen] = createSignal(false)
  const identity = () =>
    props.identityPlayerId !== undefined
      ? props.identityPlayerId
      : (account()?.playerId ?? (isEmbedded() ? userId() : null))
  const owner = () => (props.identityAccountId !== undefined ? props.identityAccountId : (account()?.accountId ?? null))
  const scope = () => JSON.stringify([props.matchId, identity(), owner(), props.refreshKey])
  const [loadedScope, setLoadedScope] = createSignal<string | null>(null)
  const [action, setAction] = createSignal<ChangeKind>('result')
  const [reason, setReason] = createSignal('')
  const [order, setOrder] = createSignal<string[]>([])
  const [assignments, setAssignments] = createSignal<Record<string, string>>({})
  const [player, setPlayer] = createSignal('')
  const [incoming, setIncoming] = createSignal('')
  const [query, setQuery] = createSignal('')
  const [editing, setEditing] = createSignal(false)
  const metadata = createMemo(() => draftMetadata(changes.snapshot()))
  const name = (id: string) =>
    props.players?.find(participant => participant.playerId === id)?.displayName ??
    metadata().state?.seats?.find(participant => participant.playerId === id)?.displayName ??
    id
  const choices = () => (changes.snapshot() ? resultChoices(changes.snapshot()!) : [])
  const enabled = () => {
    const value = changes.controls()
    return value
      ? [
          ...(value.canCorrect ? (['result', 'leaders'] as const) : []),
          ...(value.canSubstitute ? (['substitute'] as const) : []),
          ...(value.canScrap ? (['scrap'] as const) : []),
        ]
      : []
  }
  const locked = () =>
    changes.loading() || ['submitting', 'retry', 'review'].includes(changes.status()) || !!changes.controls()?.pending
  const rosterMatches = () => {
    const roster = changes.controls()?.roster
    const participants = changes.snapshot()?.participants
    return (
      !!roster &&
      !!participants &&
      roster.length === participants.length &&
      participants.every(participant => roster.includes(participant.playerId))
    )
  }
  const payload = (): MatchChangeAction | null => {
    if (action() === 'scrap') return { action: 'scrap' }
    if (action() === 'result') {
      const value = changes.snapshot()
      const placements = value ? serializeResultChoices(value, order()) : null
      return placements ? { action: 'result', placements } : null
    }
    if (action() === 'leaders') {
      const changed = Object.fromEntries(
        Object.entries(assignments()).filter(
          ([id, leader]) =>
            leader &&
            changes.snapshot()?.participants.find(participant => participant.playerId === id)?.civId !== leader,
        ),
      )
      return Object.keys(changed).length ? { action: 'leaders', leaderAssignments: changed } : null
    }
    const incomingId = playerIdFromProfile(incoming())
    return player() && incomingId && !changes.controls()?.roster.includes(incomingId)
      ? { action: 'substitute', playerId: player(), incomingPlayerId: incomingId }
      : null
  }
  const selectResult = (token: string) => {
    if (changes.snapshot()?.match.gameMode !== 'ffa' && choices().length === 2) {
      setOrder([token])
      return
    }
    setOrder(previous => (previous.includes(token) ? previous.filter(value => value !== token) : [...previous, token]))
  }
  let boundKey = ''
  let disposed = false
  createEffect(
    () => ({ matchId: props.matchId, actor: identity(), owner: owner(), scope: scope() }),
    value => {
      const key = JSON.stringify([value.matchId, value.actor, value.owner])
      setLoadedScope(null)
      let loaded: Promise<unknown>
      if (boundKey !== key) {
        changes.dispose()
        boundKey = key
        loaded = changes.bind(value.matchId, value.actor)
      } else {
        loaded = changes.load()
      }
      void loaded.then(() => {
        if (!disposed && scope() === value.scope) setLoadedScope(value.scope)
      })
    },
  )
  createEffect(
    () => ({ value: changes.snapshot(), token: changes.controls()?.resultToken }),
    ({ value }) => {
      if (!value) return
      setReason('')
      setIncoming('')
      setQuery('')
      setAssignments(
        Object.fromEntries(
          value.participants.flatMap(participant =>
            participant.civId ? [[participant.playerId, participant.civId]] : [],
          ),
        ),
      )
      setPlayer(value.participants[0]?.playerId ?? '')
      const ordered = resultChoices(value)
        .filter(choice => choice.placement != null)
        .sort((left, right) => left.placement! - right.placement!)
        .map(choice => choice.token)
      setOrder(value.match.gameMode !== 'ffa' && resultChoices(value).length === 2 ? ordered.slice(0, 1) : ordered)
    },
  )
  createEffect(enabled, actions => {
    if (actions.length && !actions.includes(untrack(action))) setAction(actions[0]!)
  })
  createEffect(changes.status, (status, previous) => {
    // A public refresh remounts this panel with the retained receipt already applied.
    // Only a change completed by this mounted panel should request another refresh.
    if (status === 'applied' && (!dialogs() || (previous != null && previous !== 'editing' && previous !== 'applied')))
      props.onApplied?.()
  })
  onSettled(() => () => {
    disposed = true
    changes.dispose()
  })
  const catalog = () => getLeaders(metadata().leaderDataVersion === 'beta' ? 'beta' : 'live')
  const leaders = () =>
    catalog().filter(
      leader =>
        !query().trim() ||
        `${leader.name} ${leader.civilization}`.toLocaleLowerCase().includes(query().trim().toLocaleLowerCase()),
    )
  const acceptedSnapshot = (): MatchActionsSnapshot | null => {
    if (!identity() || loadedScope() !== scope() || changes.loading() || changes.loadFailed()) return null
    const controls = changes.controls()
    const snapshot = changes.snapshot()
    return controls && snapshot?.match.id === props.matchId && rosterMatches() ? { controls, snapshot } : null
  }
  createEffect(
    () => JSON.stringify([props.matchId, identity(), owner()]),
    () => {
      setEditing(false)
      setHistoryOpen(false)
    },
  )
  /** The latest accepted change to players, leaders or placements. Scraps stay moderator-only. */
  const latestChange = () =>
    changes
      .history()
      .filter(change => change.action !== 'report' && change.action !== 'scrap')
      .reduce<MatchChangeHistory | null>(
        (latest, change) => (!latest || change.acceptedAt > latest.acceptedAt ? change : latest),
        null,
      )
  const knownName = (id: string | null) =>
    id
      ? (props.players?.find(participant => participant.playerId === id)?.displayName ??
        metadata().state?.seats?.find(participant => participant.playerId === id)?.displayName ??
        null)
      : null
  const hasStatus = () =>
    changes.loadFailed() ||
    !!changes.attempt() ||
    ['review', 'rejected', 'applied'].includes(changes.status()) ||
    (!!changes.controls()?.pending && !changes.attempt())

  const status = () => (
    <>
      <Show when={changes.loadFailed()}>
        <p role="alert">{t('changes_load_failed')}</p>
        <Button variant="secondary" onClick={() => void changes.load()}>
          <span class="i-ph-arrow-clockwise" aria-hidden="true" />
          {t('retry')}
        </Button>
      </Show>
      <Show when={changes.attempt()}>
        {attempt => (
          <div class="match-change-attempt">
            <p>
              <strong>{t(actionLabel(attempt().action))}</strong> <span class="ml-1">{attempt().reason}</span>
            </p>
            <Show when={changes.status() === 'retry'}>
              <p role="status">{t(changes.savedPending() ? 'change_saved_pending' : 'change_unconfirmed')}</p>
              <Button variant="primary" onClick={() => void changes.retry()}>
                <span class="i-ph-arrow-clockwise-bold" aria-hidden="true" />
                {t('retry_same_change')}
              </Button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={changes.status() === 'review'}>
        <p role="alert">{t('change_review')}</p>
        <Button variant="secondary" onClick={() => void changes.review()}>
          <span class="i-ph-arrow-clockwise" aria-hidden="true" />
          {t('review_latest_match')}
        </Button>
      </Show>
      <Show when={changes.status() === 'rejected'}>
        <p role="alert">{t('change_rejected')}</p>
      </Show>
      <Show when={changes.status() === 'applied'}>
        <p role="status">{t('change_applied')}</p>
      </Show>
      <Show when={changes.controls()?.pending && !changes.attempt()}>
        <p role="status">{t('earlier_change_pending')}</p>
        <Button variant="secondary" onClick={() => void changes.load()}>
          <span class="i-ph-arrow-clockwise" aria-hidden="true" />
          {t('refresh')}
        </Button>
      </Show>
    </>
  )
  const editor = () => (
    <Show when={enabled().length && changes.snapshot() && (!dialogs() || acceptedSnapshot())}>
      <div id={disclosureId} class="match-change-editor">
        <Show when={!dialogs()}>
          <h2>{t('match_actions')}</h2>
          <p class="client-muted">{t('current_result')}</p>
          <ul class="match-current-roster">
            <For each={changes.snapshot()?.participants}>
              {participant => (
                <li>
                  <A href={`/p/${encodeURIComponent(participant.playerId)}`}>{name(participant.playerId)}</A>
                  <span>{participant.placement == null ? '—' : `#${participant.placement}`}</span>
                  <span>
                    {catalog().find(leader => leader.id === participant.civId)?.name ?? participant.civId ?? '—'}
                  </span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <Show when={!rosterMatches()}>
          <p role="alert">{t('change_review')}</p>
          <Button variant="secondary" onClick={() => void changes.load()}>
            <span class="i-ph-arrow-clockwise" aria-hidden="true" />
            {t('refresh')}
          </Button>
        </Show>
        <form
          onSubmit={event => {
            event.preventDefault()
            const value = payload()
            if (value && rosterMatches()) void changes.submit(value, reason())
          }}
        >
          <fieldset disabled={locked() || !rosterMatches()}>
            <Show when={!dialogs()}>
              <div class="client-actions">
                <For each={enabled()}>
                  {kind => (
                    <Button
                      type="button"
                      variant="secondary"
                      aria-pressed={action() === kind ? 'true' : 'false'}
                      onClick={() => setAction(kind)}
                    >
                      <span class={actionIcon(kind)} aria-hidden="true" />
                      {t(actionLabel(kind))}
                    </Button>
                  )}
                </For>
              </div>
            </Show>
            <Show when={action() === 'result'}>
              <p>
                {t(
                  changes.snapshot()?.match.gameMode !== 'ffa' && choices().length === 2
                    ? 'choose_winner'
                    : 'choose_placement_order',
                )}
              </p>
              <Show when={metadata().permanentAlly && changes.snapshot()?.match.gameMode === 'ffa'}>
                <p>{t('keep_teammates_together')}</p>
              </Show>
              <div class="client-actions">
                <For each={choices()}>
                  {choice => (
                    <Button
                      type="button"
                      variant="secondary"
                      aria-pressed={order().includes(choice.token) ? 'true' : 'false'}
                      onClick={() => selectResult(choice.token)}
                    >
                      {order().includes(choice.token) ? `#${order().indexOf(choice.token) + 1} ` : ''}
                      {choice.playerIds.map(name).join(', ')}
                    </Button>
                  )}
                </For>
              </div>
            </Show>
            <Show when={action() === 'leaders'}>
              <label>
                {t('player')}
                <select value={player()} onChange={event => setPlayer(event.currentTarget.value)}>
                  <For each={changes.controls()?.roster}>{id => <option value={id}>{name(id)}</option>}</For>
                </select>
              </label>
              <Show
                when={!metadata().redDeath}
                fallback={
                  <label>
                    {t('leader')}
                    <select
                      value={assignments()[player()] ?? ''}
                      onChange={event =>
                        setAssignments(previous => ({ ...previous, [player()]: event.currentTarget.value }))
                      }
                    >
                      <option value="">{t('choose_leader')}</option>
                      <For each={factions}>{faction => <option value={faction.id}>{faction.name}</option>}</For>
                    </select>
                  </label>
                }
              >
                <label>
                  {t('search_leaders')}
                  <input type="search" value={query()} onInput={event => setQuery(event.currentTarget.value)} />
                </label>
                <div class="match-correction-leaders">
                  <For each={leaders()}>
                    {leader => (
                      <LeaderListItem
                        leader={leader}
                        selectionOnly
                        selected={assignments()[player()] === leader.id}
                        onSelect={value => setAssignments(previous => ({ ...previous, [player()]: value.id }))}
                      />
                    )}
                  </For>
                </div>
              </Show>
            </Show>
            <Show when={action() === 'substitute'}>
              <label>
                {t('outgoing_player')}
                <select value={player()} onChange={event => setPlayer(event.currentTarget.value)}>
                  <For each={changes.controls()?.roster}>{id => <option value={id}>{name(id)}</option>}</For>
                </select>
              </label>
              <label>
                {t('incoming_player')}
                <input
                  value={incoming()}
                  onInput={event => setIncoming(event.currentTarget.value)}
                  placeholder={t('player_profile_or_id')}
                />
              </label>
            </Show>
            <Show when={action() === 'scrap'}>
              <p>{t('scrap_consequence')}</p>
            </Show>
            <label>
              {t('change_reason')}
              <textarea
                required
                maxlength="1000"
                value={reason()}
                onInput={event => setReason(event.currentTarget.value)}
              />
            </label>
            <Button
              type="submit"
              variant={action() === 'scrap' ? 'danger' : 'primary'}
              disabled={!payload() || !reason().trim()}
            >
              <span class={action() === 'scrap' ? 'i-ph-trash' : 'i-ph-check-bold'} aria-hidden="true" />
              {t(changes.status() === 'submitting' ? 'saving' : 'save_change')}
            </Button>
          </fieldset>
        </form>
      </div>
    </Show>
  )
  const history = () => (
    <>
      <Show when={changes.historyFailed()}>
        <p role="alert">{t('changes_history_failed')}</p>
      </Show>
      <MatchChanges changes={changes.history()} players={props.players} inDialog={dialogs()} />
    </>
  )
  const note = () => (
    <Show when={latestChange() || changes.historyFailed() || (!editing() && hasStatus())}>
      <div class="cu-match-note">
        <Show when={latestChange()}>
          {change => (
            <p>
              <Show when={knownName(change().actorId)} fallback={`${t('match_result_changed')} `}>
                {actor => (
                  <>
                    {t('match_result_changed_by')}{' '}
                    <A class="cu-text-link" href={`/p/${encodeURIComponent(change().actorId!)}`}>
                      {actor()}
                    </A>{' '}
                  </>
                )}
              </Show>
              {t('match_changed_on')} {shortDate(change().acceptedAt)}.{' '}
              <button type="button" class="cu-link-button" onClick={() => setHistoryOpen(true)}>
                {t('match_see_changes')}
              </button>
            </p>
          )}
        </Show>
        <Show when={changes.historyFailed() && !latestChange()}>
          <p role="alert">{t('changes_history_failed')}</p>
        </Show>
        <Show when={!editing()}>{status()}</Show>
      </div>
    </Show>
  )
  const menu = () => (
    <Show when={acceptedSnapshot() && enabled().length}>
      <Menu
        label={t('match_actions')}
        items={enabled().map(kind => ({
          label: t(actionLabel(kind)),
          icon: actionIcon(kind),
          tone: kind === 'scrap' ? ('danger' as const) : undefined,
          onSelect: () => {
            setAction(kind)
            setEditing(true)
          },
        }))}
      />
    </Show>
  )

  return (
    <Show when={identity()}>
      <Show when={acceptedSnapshot()}>{value => props.renderSnapshot?.(value)}</Show>
      <Show
        when={props.header}
        fallback={
          <section class="match-actions" aria-label={t('match_actions')}>
            <Show when={enabled().length}>
              <Button variant="secondary" disabled={changes.loading()} onClick={() => void changes.load()}>
                <span class="i-ph-arrow-clockwise" aria-hidden="true" />
                {t('refresh')}
              </Button>
            </Show>
            <Show when={changes.loading() && !changes.controls()}>
              <SkeletonRows count={1} height={36} />
            </Show>
            {status()}
            {editor()}
            {history()}
          </section>
        }
      >
        {header => (
          <>
            {header()({ menu: menu(), note: note() })}
            <Dialog
              open={editing()}
              title={t(actionLabel(action()))}
              closeLabel={t('close')}
              onClose={() => setEditing(false)}
            >
              <div class="match-actions" data-dialog>
                {status()}
                {editor()}
              </div>
            </Dialog>
            <Dialog
              open={historyOpen()}
              wide
              title={t('match_changes')}
              closeLabel={t('close')}
              onClose={() => setHistoryOpen(false)}
            >
              {history()}
            </Dialog>
          </>
        )}
      </Show>
    </Show>
  )
}

export function actionLabel(action: MatchChangeHistory['action']) {
  return (
    {
      report: 'result_reported',
      result: 'correct_result',
      leaders: 'correct_leaders',
      substitute: 'replace_player',
      scrap: 'scrap_match',
    } as const
  )[action]
}

export function actionIcon(action: MatchChangeHistory['action']) {
  return {
    report: 'i-ph-flag-checkered',
    result: 'i-ph-list-numbers',
    leaders: 'i-ph-crown-simple',
    substitute: 'i-ph-swap',
    scrap: 'i-ph-trash',
  }[action]
}

/** Result-change history only. Never pass the moderator-only scrap/reliability audit here. */
export function MatchChanges(props: {
  changes: readonly MatchChangeHistory[]
  players?: readonly MatchActionPlayer[]
  /** The dialog title already names the list. */
  inDialog?: boolean
}) {
  const name = (id: string) => props.players?.find(player => player.playerId === id)?.displayName ?? id
  const visible = () => props.changes.filter(change => change.action !== 'scrap')
  const leaderName = (snapshot: MatchChangeSnapshot, id: string | null | undefined) => {
    if (!id) return '—'
    const metadata = draftMetadata(snapshot)
    return (
      (metadata.redDeath ? factions : getLeaders(metadata.leaderDataVersion === 'beta' ? 'beta' : 'live')).find(
        leader => leader.id === id,
      )?.name ?? id
    )
  }
  const participant = (snapshot: MatchChangeSnapshot, id: string) =>
    snapshot.participants.find(player => player.playerId === id)
  const rating = (snapshot: MatchChangeSnapshot, id: string) => {
    const player = participant(snapshot, id)
    if (player?.ratingSystem !== 'rp' || player.publicRatingReady === false) return '—'
    return player.publicRatingAfter ?? '—'
  }
  return (
    <Show when={visible().length}>
      <section class="match-changes" aria-label={t('match_changes')}>
        <Show when={!props.inDialog}>
          <h2>{t('match_changes')}</h2>
        </Show>
        <For each={visible()}>
          {change => (
            <article>
              <strong>{t(actionLabel(change.action))}</strong>
              <p>
                <Show when={change.actorId}>
                  {actorId => (
                    <>
                      <A class="mr-2" href={`/p/${encodeURIComponent(actorId())}`}>
                        {name(actorId())}
                      </A>{' '}
                    </>
                  )}
                </Show>
                <time datetime={new Date(change.acceptedAt).toISOString()}>{exactDate(change.acceptedAt)}</time>{' '}
                <span class="ml-2">{t(change.appliedAt ? 'change_applied' : 'change_pending')}</span>
              </p>
              <p>{change.reason}</p>
              <Show when={change.action !== 'report' ? change : null}>
                {correction => (
                  <div class="match-change-table">
                    <table>
                      <thead>
                        <tr>
                          <th>{t('player')}</th>
                          <th>{t('result')}</th>
                          <th>{t('leader')}</th>
                          <th>RP</th>
                        </tr>
                      </thead>
                      <tbody>
                        <For
                          each={[
                            ...new Set(
                              [...correction().before.participants, ...correction().after.participants].map(
                                player => player.playerId,
                              ),
                            ),
                          ]}
                        >
                          {id => (
                            <tr>
                              <th>
                                <A href={`/p/${encodeURIComponent(id)}`}>{name(id)}</A>
                              </th>
                              <td>
                                {participant(correction().before, id)?.placement ?? '—'} →{' '}
                                {change.appliedAt ? (participant(correction().after, id)?.placement ?? '—') : '…'}
                              </td>
                              <td>
                                {leaderName(correction().before, participant(correction().before, id)?.civId)} →{' '}
                                {change.appliedAt
                                  ? leaderName(correction().after, participant(correction().after, id)?.civId)
                                  : '…'}
                              </td>
                              <td>
                                {rating(correction().before, id)} →{' '}
                                {change.appliedAt ? rating(correction().after, id) : '…'}
                              </td>
                            </tr>
                          )}
                        </For>
                      </tbody>
                    </table>
                  </div>
                )}
              </Show>
            </article>
          )}
        </For>
      </section>
    </Show>
  )
}
