import type { MatchFeed } from '../../client/match-feed'
import { useLocation } from '@solidjs/router'
import { createEffect, For, Show } from 'solid-js'
import { t } from '../../client/i18n'
import { Button } from '../ui/Button'
import { SkeletonRows } from './Figures'
import { MatchRow } from './MatchRow'
import './stats.css'

const scroll = new Map<string, number>()

/** Match rows with loading, empty and "Show more" states. Returning to the list restores its scroll position. */
export function MatchList(props: {
  feed: MatchFeed
  ownerId?: string | null
  query?: string
  empty: string
  limit?: number
  restoreScroll?: boolean
}) {
  const location = useLocation()
  const items = () => (props.limit ? props.feed.items().slice(0, props.limit) : props.feed.items())
  createEffect(
    () => (props.restoreScroll ? `${location.pathname}${location.search}` : null),
    key => {
      const scroller = document.querySelector<HTMLElement>('.client-workspace')
      if (!key || !scroller) return
      const save = () => {
        scroll.set(key, scroller.scrollTop)
        if (scroll.size > 40) scroll.delete(scroll.keys().next().value!)
      }
      scroller.addEventListener('scroll', save, { passive: true })
      return () => scroller.removeEventListener('scroll', save)
    },
  )
  createEffect(
    () => ({
      key: props.restoreScroll ? `${location.pathname}${location.search}` : null,
      ready: props.feed.status() === 'ready',
    }),
    ({ key, ready }) => {
      const top = key ? scroll.get(key) : undefined
      const scroller = document.querySelector<HTMLElement>('.client-workspace')
      if (ready && scroller && top != null) scroller.scrollTop = top
    },
  )
  return (
    <Show
      when={props.feed.status() === 'ready'}
      fallback={
        <Show
          when={props.feed.status() === 'loading' || props.feed.status() === 'idle'}
          fallback={
            <div class="cu-list-message" role="status">
              <p>{t(props.feed.status() === 'unconfigured' ? 'stats_service_unavailable' : 'stats_matches_failed')}</p>
              <Show when={props.feed.status() === 'error'}>
                <Button variant="secondary" onClick={() => props.feed.retry()}>
                  {t('retry')}
                </Button>
              </Show>
            </div>
          }
        >
          <div class="cu-match-list">
            <SkeletonRows count={Math.min(props.limit ?? 6, 6)} height={84} />
          </div>
        </Show>
      }
    >
      <Show when={items().length} fallback={<p class="cu-list-message">{props.empty}</p>}>
        <div class="cu-match-list">
          <For each={items()}>{match => <MatchRow match={match} ownerId={props.ownerId} query={props.query} />}</For>
        </div>
        <Show when={!props.limit && props.feed.hasMore()}>
          <div class="cu-list-more">
            <Show when={props.feed.moreFailed()}>
              <p role="alert">{t('stats_matches_failed')}</p>
            </Show>
            <Button
              variant="secondary"
              disabled={props.feed.loadingMore()}
              aria-busy={props.feed.loadingMore() ? 'true' : undefined}
              onClick={() => props.feed.more()}
            >
              {t('stats_show_more')}
            </Button>
          </div>
        </Show>
      </Show>
    </Show>
  )
}
