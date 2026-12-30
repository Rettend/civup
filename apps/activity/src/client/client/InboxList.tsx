import type { MatchPlayer } from '../components/stats/format'
import type { PlayerIdentity, PublicMatch } from './public-data'
import type { InboxItem } from '@civup/session'
import type { JSX } from '@solidjs/web'
import { createMemo, For, onSettled, Show } from 'solid-js'
import { RatingChange, Skeleton } from '../components/stats/Figures'
import { exactDate, isFfa, matchResult, matchTeams, modeLine, timeAgo } from '../components/stats/format'
import { LeaderPortrait, PlayerName, profileHref } from '../components/stats/Identity'
import { Button } from '../components/ui/Button'
import { t } from './i18n'
import { inboxPlayerId, isResult } from './inbox-details'
import { A } from './Link'
import { notificationLabels } from './notification-labels'
import { formatStatistic } from './StatisticsChart'
import './social.css'

const MAX_LEADERS = 12

export interface InboxListProps {
  items: readonly InboxItem[]
  playerId: string | null
  /** Undefined while the match or player is being read, null when it could not be read. */
  match: (item: InboxItem) => PublicMatch | null | undefined
  player: (item: InboxItem) => PlayerIdentity | null | undefined
  isNew: (item: InboxItem) => boolean
  busy: (item: InboxItem) => boolean
  failed: (item: InboxItem) => boolean
  onOpenMatch: (sessionId: string) => void
  onRespond: (item: InboxItem, response: 'accept' | 'decline') => void
  /** Called with each row's element; returns the cleanup. */
  watch?: (element: HTMLElement, id: string) => () => void
}

export function InboxList(props: InboxListProps) {
  return (
    <ul class="inbox-list">
      <For each={props.items} keyed={item => item.id}>
        {item => <InboxRow {...props} item={item()} />}
      </For>
    </ul>
  )
}

type RowProps = InboxListProps & { item: InboxItem }

function InboxRow(props: RowProps) {
  let element!: HTMLLIElement
  onSettled(() => props.watch?.(element, props.item.id))
  const sessionId = () => (typeof props.item.payload.sessionId === 'string' ? props.item.payload.sessionId : null)
  const match = createMemo(() => (isResult(props.item) ? props.match(props.item) : null))
  const result = createMemo(() => (match() ? matchResult(match()!, props.playerId) : null))
  const label = () =>
    [
      result()?.label,
      match() && modeLine(match()!),
      (!match() || props.item.event === 'result_revised') && t(notificationLabels[props.item.event]),
      exactDate(props.item.createdAt),
    ]
      .filter(Boolean)
      .join(', ')
  return (
    <li
      ref={element}
      class="inbox-row"
      data-kind={isResult(props.item) ? 'result' : 'person'}
      data-result={result()?.kind}
      data-new={props.isNew(props.item) || undefined}
    >
      <Show when={sessionId()}>
        {id => (
          <button
            type="button"
            class="inbox-row-open"
            aria-label={isResult(props.item) ? label() : t('social_view_match')}
            onClick={() => props.onOpenMatch(id())}
          />
        )}
      </Show>
      <Show when={isResult(props.item)} fallback={<PersonRow {...props} />}>
        <Show when={match() !== undefined} fallback={<ResultSkeleton />}>
          <Show when={match()} fallback={<PlainRow item={props.item} icon="i-ph:trophy" />}>
            {value => <ResultRow item={props.item} match={value()} playerId={props.playerId} />}
          </Show>
        </Show>
      </Show>
      <Show when={props.failed(props.item)}>
        <p class="social-error" role="alert">
          {t('social_action_failed')}
        </p>
      </Show>
    </li>
  )
}

function Time(props: { item: InboxItem }) {
  return (
    <time class="inbox-time" datetime={new Date(props.item.createdAt).toISOString()}>
      {timeAgo(props.item.createdAt)}
    </time>
  )
}

function ResultRow(props: { item: InboxItem; match: PublicMatch; playerId: string | null }) {
  const player = () => props.match.participants.find(value => value.playerId === props.playerId) ?? null
  const result = () => matchResult(props.match, props.playerId)
  const teams = createMemo((): MatchPlayer[][] => {
    const groups = matchTeams(props.match)
    return isFfa(props.match) ? [groups.flat().slice(0, MAX_LEADERS)] : groups
  })
  const more = () => props.match.participants.length - teams().flat().length
  return (
    <div class="inbox-row-body">
      <Show
        when={player()?.leaderId}
        fallback={
          <span class="inbox-icon" data-size="48">
            <span class="i-ph:trophy" aria-hidden="true" />
          </span>
        }
      >
        <LeaderPortrait leaderId={player()!.leaderId} version={props.match.leaderDataVersion} size={48} plain />
      </Show>
      <div class="inbox-row-text">
        <div class="inbox-row-line">
          <strong class="inbox-result">{result().label}</strong>
          <Show when={props.item.event === 'result_revised'}>
            <span class="inbox-changed">
              <span class="i-ph:pencil-simple-bold" aria-hidden="true" />
              <span>{t('match_result_changed')}</span>
            </span>
          </Show>
          <Show when={player()}>{value => <RatingChange rating={value().rating} />}</Show>
        </div>
        <div class="inbox-row-line">
          <span class="inbox-mode">{modeLine(props.match)}</span>
          <Time item={props.item} />
        </div>
        <div class="inbox-teams">
          <For each={teams()}>
            {team => (
              <span>
                <For each={team}>
                  {value => (
                    <LeaderPortrait leaderId={value.leaderId} version={props.match.leaderDataVersion} size={20} plain />
                  )}
                </For>
              </span>
            )}
          </For>
          <Show when={more() > 0}>
            <span class="cu-muted cu-num">+{formatStatistic(more())}</span>
          </Show>
        </div>
      </div>
    </div>
  )
}

function ResultSkeleton() {
  return (
    <div class="inbox-row-body" role="status" aria-label={t('loading')}>
      <Skeleton width="48px" height={48} round />
      <div class="inbox-row-text">
        <Skeleton width="45%" height={14} />
        <Skeleton width="70%" height={12} />
        <Skeleton width="60%" height={18} />
      </div>
    </div>
  )
}

function PlainRow(props: { item: InboxItem; icon: string; children?: JSX.Element }) {
  return (
    <div class="inbox-row-body">
      <span class="inbox-icon" data-size={isResult(props.item) ? '48' : '32'}>
        <span class={props.icon} aria-hidden="true" />
      </span>
      <div class="inbox-row-text">
        <strong>{t(notificationLabels[props.item.event])}</strong>
        <Time item={props.item} />
      </div>
      {props.children}
    </div>
  )
}

function PersonRow(props: RowProps) {
  const id = () => inboxPlayerId(props.item)
  const player = () => props.player(props.item)
  return (
    <Show
      when={id()}
      fallback={
        <PlainRow item={props.item} icon="i-ph:bell">
          <Actions {...props} />
        </PlainRow>
      }
    >
      {playerId => (
        <div class="inbox-row-body">
          <div class="inbox-row-text">
            <Show
              when={player()}
              fallback={
                <Show when={player() === null} fallback={<PersonSkeleton />}>
                  <A class="inbox-person" href={profileHref(playerId())}>
                    <span class="inbox-icon" data-size="32">
                      <span class="i-ph:user" aria-hidden="true" />
                    </span>
                    {t('profile')}
                  </A>
                </Show>
              }
            >
              {value => <PlayerName player={value()} avatar={32} strong />}
            </Show>
            <span class="inbox-person-event">
              {t(notificationLabels[props.item.event])}
              <Time item={props.item} />
            </span>
          </div>
          <Actions {...props} unnamed={player() === undefined} />
        </div>
      )}
    </Show>
  )
}

function Actions(props: RowProps & { unnamed?: boolean }) {
  const answerable = () =>
    props.item.actionable &&
    props.item.actionId &&
    (props.item.event === 'friend_request' || props.item.event === 'invite')
  return (
    <Show when={answerable()}>
      <div class="inbox-actions">
        <Button
          variant="secondary"
          size="sm"
          disabled={props.unnamed || props.busy(props.item)}
          aria-label={props.item.event === 'invite' ? t('social_accept_invite') : undefined}
          onClick={() => props.onRespond(props.item, 'accept')}
        >
          {t('social_accept')}
        </Button>
        <Button
          variant="quiet"
          size="sm"
          disabled={props.unnamed || props.busy(props.item)}
          onClick={() => props.onRespond(props.item, 'decline')}
        >
          {t('social_decline')}
        </Button>
      </div>
    </Show>
  )
}

function PersonSkeleton() {
  return (
    <span class="inbox-person" role="status" aria-label={t('loading')}>
      <Skeleton width="32px" height={32} round />
      <Skeleton width="96px" height={13} />
    </span>
  )
}
