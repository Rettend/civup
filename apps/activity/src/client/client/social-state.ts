import type {
  Friendship,
  InboxItem,
  MatchInvite,
  NotificationPreferences,
  PlayerPresence,
  PresenceVisibility,
  SocialControl,
  SocialPage,
  SocialPlayer,
} from '@civup/session'
import { createSignal, latest, untrack } from 'solid-js'
import { activityApiGet, activityApiPost, activityFetch } from '../lib/activity-request'

export type InboxFilter = 'all' | 'unread' | 'actionable'
export type FriendFilter = Friendship['state']
export interface InboxCounts {
  unread: number
  actionable: number
  moreUnread: boolean
  moreActionable: boolean
}
export interface SocialServices {
  get: <T>(path: string, signal?: AbortSignal) => Promise<T>
  write: <T>(path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown) => Promise<T>
}
const emptyPage = <T>(): SocialPage<T> => ({ items: [], nextCursor: null })
const countsEmpty = (): InboxCounts => ({ unread: 0, actionable: 0, moreUnread: false, moreActionable: false })
export const socialServices: SocialServices = {
  get: (path, signal) => activityApiGet(path, { signal, cache: 'no-store' }),
  async write<T>(path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<T> {
    if (method === 'POST') return activityApiPost<T>(path, body ?? {})
    const response = await activityFetch(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    if (!response.ok) throw new Error(`Social request failed (${response.status})`)
    return response.json() as Promise<T>
  },
}

export function createSocialState(services: SocialServices) {
  const [identity, setIdentity] = createSignal<string | null>(null)
  const [identityGeneration, setIdentityGeneration] = createSignal(0)
  const [sessionId, setSessionId] = createSignal<string | null>(null)
  const [sessionPhase, setSessionPhase] = createSignal<string | null>(null)
  const [friends, setFriends] = createSignal<Record<FriendFilter, SocialPage<Friendship>>>({
    accepted: emptyPage(),
    incoming: emptyPage(),
    outgoing: emptyPage(),
  })
  const [inbox, setInbox] = createSignal<Record<InboxFilter, SocialPage<InboxItem>>>({
    all: emptyPage(),
    unread: emptyPage(),
    actionable: emptyPage(),
  })
  const [counts, setCounts] = createSignal<InboxCounts>(countsEmpty())
  const [controls, setControls] = createSignal<SocialControl[]>([])
  const [presence, setPresence] = createSignal<PlayerPresence[]>([])
  const [visibility, setVisibility] = createSignal<PresenceVisibility>('friends')
  const [preferences, setPreferences] = createSignal<NotificationPreferences | null>(null)
  const [searchResults, setSearchResults] = createSignal<SocialPlayer[]>([])
  const [pending, setPending] = createSignal<string[]>([])
  const [errors, setErrors] = createSignal<string[]>([])
  const busy = new Set<string>()
  const requests = new Map<string, AbortController>()
  const timestamps = new Map<string, number>()
  const inviteKeys = new Map<string, string>()
  const inboxObservers = new Set<(items: readonly InboxItem[], playerId: string, generation: number) => void>()
  const identityResetObservers = new Set<() => void>()
  let generation = 0
  let currentId: string | null = null
  let searchVersion = 0
  let presenceExpiry: ReturnType<typeof setTimeout> | undefined
  const isCurrent = (version: number) => version === generation && currentId !== null
  function failed(key: string, error: unknown) {
    console.error('Social action failed', key, error)
    setErrors(previous => [...previous.filter(value => value !== key), key])
  }
  async function read<T>(
    key: string,
    path: string,
    accept: (value: T) => void,
    fresh = false,
    load?: (signal: AbortSignal) => Promise<T>,
  ) {
    if (fresh && requests.has(key)) cancelRead(key)
    if (!currentId || busy.has(key) || (!fresh && Date.now() - (timestamps.get(key) ?? 0) < 30_000)) return
    const version = generation
    const controller = new AbortController()
    requests.set(key, controller)
    busy.add(key)
    setPending([...busy])
    setErrors(previous => previous.filter(value => value !== key))
    try {
      const value = await (load ? load(controller.signal) : services.get<T>(path, controller.signal))
      if (version === generation && !controller.signal.aborted) {
        accept(value)
        timestamps.set(key, Date.now())
      }
    } catch (error) {
      if (version === generation && !controller.signal.aborted) failed(key, error)
    } finally {
      if (requests.get(key) === controller) {
        requests.delete(key)
        busy.delete(key)
        setPending([...busy])
      }
    }
  }
  function cancelRead(key: string) {
    requests.get(key)?.abort()
    requests.delete(key)
    busy.delete(key)
    timestamps.delete(key)
    setPending([...busy])
  }
  async function action<T>(
    key: string,
    path: string,
    method: 'POST' | 'PUT' | 'DELETE',
    body?: unknown,
  ): Promise<{ value: T } | null> {
    if (!currentId || busy.has(key)) return null
    const version = generation
    busy.add(key)
    setPending([...busy])
    setErrors(previous => previous.filter(value => value !== key))
    try {
      const value = await services.write<T>(path, method, body)
      return version === generation ? { value } : null
    } catch (error) {
      if (version === generation) failed(key, error)
      return null
    } finally {
      if (version === generation) {
        busy.delete(key)
        setPending([...busy])
      }
    }
  }
  function clear() {
    generation++
    // Revoke local side effects synchronously, before staged reactive effects can run.
    for (const observer of identityResetObservers) {
      try {
        observer()
      } catch (error) {
        console.error('Identity observer failed', error)
      }
    }
    setIdentityGeneration(generation)
    searchVersion++
    requests.forEach(controller => controller.abort())
    requests.clear()
    busy.clear()
    timestamps.clear()
    inviteKeys.clear()
    setFriends({ accepted: emptyPage(), incoming: emptyPage(), outgoing: emptyPage() })
    setInbox({ all: emptyPage(), unread: emptyPage(), actionable: emptyPage() })
    setControls([])
    setVisibility('friends')
    setPresence([])
    clearTimeout(presenceExpiry)
    setCounts(countsEmpty())
    setPreferences(null)
    setSearchResults([])
    setErrors([])
    setPending([])
    setSessionId(null)
    setSessionPhase(null)
  }
  function identify(id: string | null) {
    if (id === currentId) return
    clear()
    currentId = id
    setIdentity(id)
    if (id) {
      void read<{ player: SocialPlayer; privacy: { presence: PresenceVisibility } }>(
        'me',
        '/api/social/me',
        value => setVisibility(value.privacy.presence),
        true,
      )
    }
  }
  async function loadFriends(filter: FriendFilter, more = false, fresh = false) {
    const version = generation
    let presenceIds = friends().accepted.items.map(friend => friend.player.playerId)
    const cursor = more ? friends()[filter].nextCursor : null
    if (more && !cursor) return
    await read<SocialPage<Friendship>>(
      `friends:${filter}`,
      `/api/social/friends?state=${filter}&limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      value => {
        setFriends(previous => ({
          ...previous,
          [filter]: { ...value, items: more ? unique([...previous[filter].items, ...value.items]) : value.items },
        }))
        if (filter === 'accepted') {
          presenceIds = (more ? unique([...untrack(() => friends().accepted.items), ...value.items]) : value.items).map(
            friend => friend.player.playerId,
          )
        }
      },
      fresh || more,
    )
    if (!isCurrent(version)) return
    if (filter === 'accepted') {
      if (presenceIds.length) {
        await read<{ items: PlayerPresence[] }>(
          'presence',
          '/api/social/presence',
          value => {
            setPresence(value.items)
            clearTimeout(presenceExpiry)
            presenceExpiry = setTimeout(() => {
              if (isCurrent(version)) {
                setPresence([])
                timestamps.delete('presence')
              }
            }, 180_000)
          },
          fresh || more,
          async signal => {
            const items: PlayerPresence[] = []
            for (let offset = 0; offset < presenceIds.length; offset += 50) {
              const page = await services.get<{ items: PlayerPresence[] }>(
                `/api/social/presence?playerIds=${presenceIds.slice(offset, offset + 50).join(',')}`,
                signal,
              )
              items.push(...page.items)
            }
            return { items }
          },
        )
      } else {
        setPresence([])
        clearTimeout(presenceExpiry)
      }
    }
  }
  async function loadInbox(filter: InboxFilter, more = false, fresh = false) {
    const version = generation
    const cursor = more ? inbox()[filter].nextCursor : null
    if (more && !cursor) return
    await read<SocialPage<InboxItem>>(
      `inbox:${filter}`,
      `/api/social/inbox?filter=${filter}&limit=20${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`,
      value => {
        // Reuse accepted, identity-fenced reads; alert delivery never fetches inbox history.
        for (const observer of inboxObservers) {
          try {
            observer(value.items, currentId!, generation)
          } catch (error) {
            console.error('Inbox observer failed', error)
          }
        }
        setInbox(previous => ({
          ...previous,
          [filter]: {
            ...value,
            items: (more ? unique([...previous[filter].items, ...value.items]) : value.items).filter(item =>
              belongsInInbox(filter, item),
            ),
          },
        }))
      },
      fresh || more,
    )
    if (isCurrent(version)) await loadCounts(fresh)
  }
  const loadCounts = (fresh = false) => read<InboxCounts>('counts', '/api/social/inbox/counts', setCounts, fresh)
  const loadControls = (fresh = false) =>
    read<{ items: SocialControl[] }>('controls', '/api/social/controls', value => setControls(value.items), fresh)
  const loadPreferences = (fresh = false) =>
    read<NotificationPreferences>('preferences', '/api/social/preferences', setPreferences, fresh)
  async function refreshRelationships() {
    await Promise.all([
      loadFriends('accepted', false, true),
      loadFriends('incoming', false, true),
      loadFriends('outgoing', false, true),
      loadControls(true),
      loadCounts(true),
    ])
  }
  function invalidateInbox(update: (item: InboxItem) => InboxItem) {
    for (const filter of ['all', 'unread', 'actionable']) cancelRead(`inbox:${filter}`)
    setInbox(
      previous =>
        Object.fromEntries(
          Object.entries(previous).map(([filter, page]) => [
            filter,
            {
              ...page,
              items: page.items.map(update).filter(item => belongsInInbox(filter as InboxFilter, item)),
            },
          ]),
        ) as Record<InboxFilter, SocialPage<InboxItem>>,
    )
  }
  async function friendAction(kind: 'request' | 'accept' | 'dismiss' | 'remove', id: string) {
    const version = generation
    const path =
      kind === 'request'
        ? '/api/social/friends/requests'
        : kind === 'remove'
          ? `/api/social/friends/${encodeURIComponent(id)}`
          : `/api/social/friends/requests/${encodeURIComponent(id)}${kind === 'accept' ? '/accept' : ''}`
    const result = await action(
      `friend:${id}`,
      path,
      kind === 'dismiss' || kind === 'remove' ? 'DELETE' : 'POST',
      kind === 'request' ? { recipientId: id } : undefined,
    )
    if (!result || !isCurrent(version)) return false
    if (kind !== 'request') {
      invalidateInbox(item =>
        item.event === 'friend_request' &&
        (item.actionId === id || (kind === 'remove' && item.payload.fromPlayerId === id))
          ? { ...item, actionable: false }
          : item,
      )
    }
    await refreshRelationships()
    return isCurrent(version)
  }
  async function control(playerId: string, value: { muted?: boolean; blocked?: boolean }) {
    const version = generation
    const result = await action(
      `control:${playerId}`,
      `/api/social/controls/${encodeURIComponent(playerId)}`,
      'PUT',
      value,
    )
    if (!result || !isCurrent(version)) return false
    if (value.blocked) {
      invalidateInbox(item =>
        (item.event === 'friend_request' || item.event === 'invite') && item.payload.fromPlayerId === playerId
          ? { ...item, actionable: false }
          : item,
      )
      await refreshRelationships()
    } else {
      await loadControls(true)
    }
    return isCurrent(version)
  }
  async function search(query: string) {
    const version = ++searchVersion
    setSearchResults([])
    cancelRead('search')
    setErrors(previous => previous.filter(value => value !== 'search'))
    if (!/^[A-Za-z0-9_.]{2,32}$/.test(query)) return
    await read<{ items: SocialPlayer[] }>(
      'search',
      `/api/social/players?q=${encodeURIComponent(query)}&limit=20`,
      value => {
        if (version === searchVersion) setSearchResults(value.items)
      },
      true,
    )
  }
  async function markRead(id: string) {
    const version = generation
    if (!(await action(`read:${id}`, '/api/social/inbox/read', 'POST', { ids: [id] }))) return false
    if (!isCurrent(version)) return false
    const now = Date.now()
    invalidateInbox(item => (item.id === id ? { ...item, readAt: now } : item))
    await loadCounts(true)
    return isCurrent(version)
  }
  async function respond(item: InboxItem, response: 'accept' | 'decline'): Promise<MatchInvite | true | null> {
    const version = generation
    if (!item.actionable || !item.actionId) return null
    let result: { value: MatchInvite } | { value: unknown } | null
    if (item.event === 'friend_request') {
      result = await action(
        `inbox-action:${item.id}`,
        `/api/social/friends/requests/${encodeURIComponent(item.actionId)}${response === 'accept' ? '/accept' : ''}`,
        response === 'accept' ? 'POST' : 'DELETE',
      )
    } else if (item.event === 'invite') {
      result = await action<MatchInvite>(
        `inbox-action:${item.id}`,
        `/api/social/invites/${encodeURIComponent(item.actionId)}/respond`,
        'POST',
        { response },
      )
    } else {
      return null
    }
    if (!result || !isCurrent(version)) return null
    invalidateInbox(value => (value.actionId === item.actionId ? { ...value, actionable: false } : value))
    await refreshRelationships()
    if (!isCurrent(version)) return null
    return item.event === 'invite' ? (result.value as MatchInvite) : true
  }
  async function invite(recipientId: string) {
    const version = generation
    const session = sessionId()
    if (!session) return false
    const key = `${session}:${recipientId}`
    const requestId = inviteKeys.get(key) ?? crypto.randomUUID()
    inviteKeys.set(key, requestId)
    const result = await action(`invite:${recipientId}`, '/api/social/invites', 'POST', {
      recipientId,
      sessionId: session,
      requestId,
    })
    if (!result || !isCurrent(version)) return false
    inviteKeys.delete(key)
    return true
  }
  async function saveVisibility(value: PresenceVisibility) {
    const version = generation
    if ((await action('privacy', '/api/social/privacy', 'PUT', { presence: value })) && isCurrent(version)) {
      setVisibility(value)
      return true
    }
    return false
  }
  async function savePreferences(value: NotificationPreferences) {
    const version = generation
    const result = await action<NotificationPreferences>('preferences-save', '/api/social/preferences', 'PUT', value)
    if (!result || !isCurrent(version)) return false
    setPreferences(result.value)
    return true
  }
  return {
    identity,
    identityGeneration,
    captureIdentity: () => generation,
    isCurrent,
    identify,
    sessionId,
    setSessionId,
    sessionPhase,
    setSessionContext: (id: string | null, phase: string | null = null) => {
      setSessionId(id)
      setSessionPhase(phase)
    },
    friends,
    inbox,
    observeInbox: (observer: (items: readonly InboxItem[], playerId: string, generation: number) => void) => {
      inboxObservers.add(observer)
      return () => {
        inboxObservers.delete(observer)
      }
    },
    observeIdentityReset: (observer: () => void) => {
      identityResetObservers.add(observer)
      return () => {
        identityResetObservers.delete(observer)
      }
    },
    counts,
    controls,
    presence,
    visibility,
    preferences,
    searchResults,
    pending,
    errors,
    loadFriends,
    loadInbox,
    loadCounts,
    loadControls,
    loadPreferences,
    friendAction,
    control,
    search,
    markRead,
    respond,
    invite,
    saveVisibility,
    savePreferences,
    dispose: () => {
      clear()
      currentId = null
      setIdentity(null)
    },
  }
}
function belongsInInbox(filter: InboxFilter, item: InboxItem) {
  return filter === 'all' || (filter === 'unread' ? item.readAt === null : item.actionable)
}
function unique<T extends { id: string }>(items: T[]): T[] {
  return [...new Map(items.map(item => [item.id, item])).values()]
}
export const social = createSocialState(socialServices)

/** One foreground heartbeat owner; no per-render writes or background list polling. */
export function startSocialPresence(
  readSession: () => string | null,
  services: SocialServices = socialServices,
  readPhase: () => string | null = () => null,
) {
  let stopped = false
  let lastForeground = 0
  let active = false
  let lastContext: string | null = null
  const leave = () => {
    if (!active) return
    active = false
    void services
      .write('/api/social/presence', 'POST', { foreground: false })
      .catch(error => console.error('Presence leave failed', error))
  }
  const update = () => {
    if (stopped) return
    const foreground = document.visibilityState !== 'hidden' && document.hasFocus()
    // Timers/focus events and the effect's apply phase take an imperative snapshot.
    // latest includes the context just staged by SocialRuntime before this heartbeat.
    const [session, phase] = untrack(() => [latest(readSession), latest(readPhase)])
    const context = JSON.stringify([session, phase])
    if (foreground && context === lastContext && Date.now() - lastForeground < 60_000) return
    if (!foreground && !active) return
    if (foreground) {
      lastForeground = Date.now()
      lastContext = context
    }
    active = foreground
    void services
      .write('/api/social/presence', 'POST', {
        foreground,
        ...(foreground && session ? { sessionId: session } : {}),
      })
      .catch(error => console.error('Presence update failed', error))
    if (foreground) void social.loadCounts()
  }
  const interval = setInterval(update, 60_000)
  document.addEventListener('visibilitychange', update)
  window.addEventListener('focus', update)
  window.addEventListener('blur', leave)
  window.addEventListener('pagehide', leave)
  update()
  const stop = () => {
    stopped = true
    clearInterval(interval)
    document.removeEventListener('visibilitychange', update)
    window.removeEventListener('focus', update)
    window.removeEventListener('blur', leave)
    window.removeEventListener('pagehide', leave)
    leave()
  }
  return Object.assign(stop, { update })
}
