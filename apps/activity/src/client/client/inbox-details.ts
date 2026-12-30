import type { MatchPage, PlayerIdentity, PublicMatch } from './public-data'
import type { InboxItem } from '@civup/session'
import { createSignal } from 'solid-js'
import { knownPlayer, readPlayerIdentities, rememberPlayers } from '../components/stats/lineup'
import { readPublic, statisticsQuery } from './public-data'
import { social } from './social-state'

const RETRY_MS = 30_000
const PLAYERS_PER_READ = 10

interface MatchEntry {
  revision: number
  /** Null when the match could not be read. */
  match: PublicMatch | null
  at: number
}

export const isResult = (item: InboxItem) => item.event === 'result_reported' || item.event === 'result_revised'

export function inboxPlayerId(item: InboxItem) {
  const id = item.payload.fromPlayerId
  return id === undefined || isResult(item) ? null : String(id)
}

function inboxMatchId(item: InboxItem) {
  return isResult(item) && typeof item.payload.matchId === 'string' ? item.payload.matchId : null
}

const inboxRevision = (item: InboxItem) => Number(item.payload.revision) || 0

/** Matches and players behind the inbox rows, read together and kept until the account changes. */
function createInboxDetails() {
  const [matches, setMatches] = createSignal<Readonly<Record<string, MatchEntry>>>({})
  const [missing, setMissing] = createSignal<readonly string[]>([])
  const entries = new Map<string, MatchEntry>()
  const reading = new Map<string, number>()
  const asked = new Map<string, number>()
  let controller = new AbortController()

  function save(found: readonly (readonly [string, PublicMatch | null])[], wanted: ReadonlyMap<string, number>) {
    for (const [id, match] of found) {
      const revision = wanted.get(id)!
      if ((entries.get(id)?.revision ?? 0) <= revision) entries.set(id, { revision, match, at: Date.now() })
    }
    setMatches(Object.fromEntries(entries))
  }
  function needsRead(id: string, revision: number) {
    if ((reading.get(id) ?? -1) >= revision) return false
    const entry = entries.get(id)
    if (!entry || entry.revision < revision) return true
    const complete = entry.match?.participants.every(player => player.rating.ready)
    return !complete && Date.now() - entry.at > RETRY_MS
  }

  async function loadMatches(playerId: string, items: readonly InboxItem[]) {
    const wanted = new Map<string, number>()
    let newest = 0
    for (const item of items) {
      const id = inboxMatchId(item)
      if (!id || !needsRead(id, inboxRevision(item))) continue
      wanted.set(id, Math.max(inboxRevision(item), wanted.get(id) ?? 0))
      newest = Math.max(newest, item.createdAt)
    }
    if (!wanted.size) return
    const { signal } = controller
    for (const [id, revision] of wanted) reading.set(id, revision)
    // Ending at the newest notification keeps an older cached list from answering for a changed result.
    const page = await readPublic<MatchPage>(
      `/matches${statisticsQuery({
        season: 'all',
        playerId,
        to: String(newest + 60_000),
        limit: String(Math.min(50, wanted.size * 2 + 8)),
      })}`,
      signal,
    )
    if (signal.aborted) return
    const listed = page.status === 'ready' ? page.data.items.filter(match => wanted.has(match.id)) : []
    const found = new Map<string, PublicMatch | null>(listed.map(match => [match.id, match]))
    const rest = [...wanted.keys()].filter(id => !found.has(id))
    save([...found], wanted)
    await Promise.all(
      rest.map(async id => {
        const result =
          page.status === 'ready' ? await readPublic<PublicMatch>(`/matches/${encodeURIComponent(id)}`, signal) : null
        if (!signal.aborted) save([[id, result?.status === 'ready' ? result.data : null]], wanted)
      }),
    )
    if (signal.aborted) return
    for (const [id, revision] of wanted) if (reading.get(id) === revision) reading.delete(id)
  }

  const friend = (id: string) =>
    [...social.friends().incoming.items, ...social.friends().accepted.items].find(value => value.player.playerId === id)
      ?.player

  async function loadPlayers(items: readonly InboxItem[]) {
    const wanted = items.filter(item => {
      const id = inboxPlayerId(item)
      return id && !friend(id) && !knownPlayer(id) && Date.now() - (asked.get(id) ?? 0) > RETRY_MS
    })
    const ids = [...new Set(wanted.map(item => inboxPlayerId(item)!))]
    if (!ids.length) return
    const { signal } = controller
    for (const id of ids) asked.set(id, Date.now())
    const found = new Set<string>()
    for (let offset = 0; offset < ids.length; offset += PLAYERS_PER_READ) {
      const players = await readPlayerIdentities(ids.slice(offset, offset + PLAYERS_PER_READ), signal)
      if (signal.aborted) return
      rememberPlayers(players)
      for (const player of players) found.add(player.playerId)
    }
    const rest = wanted.filter(item => !found.has(inboxPlayerId(item)!))
    if (!rest.length) return
    if (rest.some(item => item.event === 'friend_request')) await social.loadFriends('incoming')
    if (rest.some(item => item.event !== 'friend_request')) await social.loadFriends('accepted')
    if (!signal.aborted) setMissing(previous => [...new Set([...previous, ...rest.map(item => inboxPlayerId(item)!)])])
  }

  return {
    load(playerId: string, items: readonly InboxItem[]) {
      void loadMatches(playerId, items)
      void loadPlayers(items)
    },
    /** Undefined while the match is being read. */
    match(item: InboxItem): PublicMatch | null | undefined {
      const id = inboxMatchId(item)
      if (!id) return null
      const entry = matches()[id]
      return entry && entry.revision >= inboxRevision(item) ? entry.match : undefined
    },
    /** Undefined while the player is being read. */
    player(item: InboxItem): PlayerIdentity | null | undefined {
      const id = inboxPlayerId(item)
      if (!id) return null
      return friend(id) ?? knownPlayer(id) ?? (missing().includes(id) ? null : undefined)
    },
    clear() {
      controller.abort()
      controller = new AbortController()
      entries.clear()
      reading.clear()
      asked.clear()
      setMatches({})
      setMissing([])
    },
  }
}

export const inboxDetails = createInboxDetails()
social.observeIdentityReset(inboxDetails.clear)
