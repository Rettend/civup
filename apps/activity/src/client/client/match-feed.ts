import type { MatchPage, PublicMatch, PublicRead } from './public-data'
import { createEffect, createSignal, onSettled, untrack } from 'solid-js'
import { readPublic, readSubject } from './public-data'

export interface MatchFeed {
  status: () => PublicRead<unknown>['status']
  items: () => PublicMatch[]
  hasMore: () => boolean
  loadingMore: () => boolean
  moreFailed: () => boolean
  more: () => void
  retry: () => void
}

/** Loaded pages per query, so returning to a list keeps its rows and scroll position. */
const cache = new Map<string, { items: PublicMatch[]; nextCursor: string | null }>()

/** Cursor pagination with "Show more". `path` is the first-page path without a cursor. */
export function createMatchFeed(path: () => string | null, refresh: () => unknown = () => null): MatchFeed {
  const [status, setStatus] = createSignal<PublicRead<unknown>['status']>('loading')
  const [items, setItems] = createSignal<PublicMatch[]>([])
  const [cursor, setCursor] = createSignal<string | null>(null)
  const [loadingMore, setLoadingMore] = createSignal(false)
  const [moreFailed, setMoreFailed] = createSignal(false)
  const [reload, setReload] = createSignal(0)
  let shown: string | null = null
  let reading: AbortController | undefined
  let extending: AbortController | undefined
  const abort = () => {
    reading?.abort()
    extending?.abort()
  }
  // Takes the rows as arguments because signal reads lag behind writes until Solid flushes.
  const show = (key: string, rows: PublicMatch[], nextCursor: string | null) => {
    shown = key
    setItems(rows)
    setCursor(nextCursor)
    cache.delete(key)
    cache.set(key, { items: rows, nextCursor })
    if (cache.size > 30) cache.delete(cache.keys().next().value!)
  }
  createEffect(
    () => ({ key: path(), reload: reload(), refresh: refresh() }),
    ({ key }) => {
      abort()
      setLoadingMore(false)
      setMoreFailed(false)
      if (key === null) {
        shown = null
        setItems([])
        setStatus('idle')
        return
      }
      const cached = cache.get(key)
      const keep = !cached && shown && readSubject(shown) === readSubject(key) && items().length > 0
      if (!keep) {
        shown = cached ? key : null
        setItems(cached?.items ?? [])
      }
      setCursor(cached?.nextCursor ?? null)
      setStatus(cached || keep ? 'ready' : 'loading')
      const current = new AbortController()
      reading = current
      void readPublic<MatchPage>(key, current.signal).then(result => {
        if (current.signal.aborted) return
        if (result.status !== 'ready') {
          if (!cached) {
            shown = null
            setItems([])
            setStatus(result.status)
          }
          return
        }
        const first = result.data.items
        // Keep later pages of this list after the fresh first page, including ones "Show more" added meanwhile.
        const kept = cache.get(key)
        const last = first.at(-1)
        // Rows continue from the last fresh one. Without it among the kept rows there would be a gap.
        const at = result.data.nextCursor && kept ? kept.items.findIndex(match => match.id === last?.id) : -1
        const ids = new Set(first.map(match => match.id))
        const later = at < 0 ? [] : kept!.items.slice(at + 1).filter(match => !ids.has(match.id))
        show(key, [...first, ...later], later.length ? kept!.nextCursor : result.data.nextCursor)
        setStatus('ready')
      })
    },
  )
  onSettled(() => abort)
  const more = () => {
    const key = untrack(path)
    const next = untrack(cursor)
    if (!key || !next || untrack(loadingMore)) return
    const current = new AbortController()
    extending = current
    setLoadingMore(true)
    setMoreFailed(false)
    void readPublic<MatchPage>(
      `${key}${key.includes('?') ? '&' : '?'}cursor=${encodeURIComponent(next)}`,
      current.signal,
    ).then(result => {
      if (current.signal.aborted) return
      setLoadingMore(false)
      if (result.status !== 'ready') {
        setMoreFailed(true)
        return
      }
      const rows = cache.get(key)?.items ?? untrack(items)
      const known = new Set(rows.map(match => match.id))
      show(key, [...rows, ...result.data.items.filter(match => !known.has(match.id))], result.data.nextCursor)
    })
  }
  return {
    status,
    items,
    hasMore: () => cursor() != null,
    loadingMore,
    moreFailed,
    more,
    retry: () => setReload(value => value + 1),
  }
}

/** Fixed rows, for the gallery and for lists that already have their matches. */
export function staticFeed(items: readonly PublicMatch[], hasMore = false): MatchFeed {
  return {
    status: () => 'ready',
    items: () => [...items],
    hasMore: () => hasMore,
    loadingMore: () => false,
    moreFailed: () => false,
    more: () => {},
    retry: () => {},
  }
}
