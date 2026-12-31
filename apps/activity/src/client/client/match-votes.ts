import type { PublicMatch } from './public-data'
import { createSignal } from 'solid-js'
import { ApiError } from '@civup/utils'
import { isDesktop } from '../platform/desktop-platform'
import { nativeApiRequest } from '../platform/native-transport'
import { readPreference, writePreference } from './preferences'
import { rememberServer, serverHas } from './server-features'

export interface MatchVotes {
  open: boolean
  picks: Record<number, string | null>
}

const SKIPPED = 'skipped-votes'
const SUPPORTED = 'match-votes'
/** The server closes voting after this long. */
const OPEN_FOR = 48 * 60 * 60 * 1000

/** Also remembers an earlier yes between starts, so the first match opened can ask right away. */
const supported = () => serverHas('match-votes') ?? (readPreference(SUPPORTED) === 'yes' || undefined)

function rememberVoting(has: boolean) {
  rememberServer('match-votes', has)
  writePreference(SUPPORTED, has ? 'yes' : '')
}

/** The saved picks, or null when this match can't be voted on. */
export async function readMatchVotes(matchId: string): Promise<MatchVotes | null> {
  if (serverHas('match-votes') === false) return null
  try {
    const votes = await nativeApiRequest<MatchVotes>(`/api/match/${encodeURIComponent(matchId)}/votes`)
    rememberVoting(true)
    return votes
  } catch (error) {
    const status = error instanceof ApiError ? error.status : null
    if (status === 404) rememberVoting(false)
    else if (status !== 403 && status !== 409) throw error
    return null
  }
}

export function setMatchVote(matchId: string, team: number, playerId: string | null) {
  return nativeApiRequest<void>(`/api/match/${encodeURIComponent(matchId)}/votes`, {
    method: 'POST',
    body: { team, playerId },
  })
}

const skippedMatches = () => (readPreference(SKIPPED) ?? '').split(',').filter(Boolean)

/** A vote on a match, usable while the saved picks are still loading. `settled` tells whether anything is left to answer. */
export function createMatchVote(
  match: PublicMatch,
  viewerId: string,
  reading: Promise<MatchVotes | null>,
  showOnLoad?: () => boolean,
) {
  const own = match.participants.find(player => player.playerId === viewerId)?.team
  const teams = [...new Set(match.participants.flatMap(player => player.team ?? []))].filter(
    team => match.gameMode !== '2v2' || team !== own,
  )
  const stored: MatchVotes['picks'] = Object.fromEntries(teams.map(team => [team, null]))
  const wanted = { ...stored }
  const saving = new Set<number>()
  const [picks, setPicks] = createSignal<MatchVotes['picks']>({ ...stored })
  const [failed, setFailed] = createSignal(false)
  const [available, setAvailable] = createSignal<boolean>()
  const [closed, setClosed] = createSignal(false)
  const [skipped, setSkipped] = createSignal(skippedMatches().includes(match.id))

  const loaded = reading.then(
    votes => {
      for (const team of teams) {
        stored[team] = votes?.picks[team] ?? null
        if (!votes?.open || !saving.has(team)) wanted[team] = stored[team]
      }
      setPicks({ ...wanted })
      setClosed(!votes?.open)
      setAvailable(votes != null)
    },
    error => {
      console.error('The votes of a match could not be read', error)
      setAvailable(true)
    },
  )

  async function save(team: number) {
    if (saving.has(team)) return
    saving.add(team)
    try {
      await loaded
      while (wanted[team] !== stored[team]) {
        const playerId = wanted[team]!
        await setMatchVote(match.id, team, playerId)
        stored[team] = playerId
      }
    } catch (error) {
      console.error('A vote could not be saved', error)
      wanted[team] = stored[team]!
      setPicks({ ...wanted })
      setFailed(true)
    } finally {
      saving.delete(team)
    }
  }

  return {
    match,
    viewerId,
    picks,
    failed,
    closed,
    skipped,
    visible: () => !skipped() && (showOnLoad ? available() && showOnLoad() : available() !== false),
    settled: () => skipped() || closed() || Object.values(picks()).every(playerId => playerId !== null),
    /** Picks a player, or takes the pick back when they already have it. */
    pick(team: number, playerId: string) {
      wanted[team] = wanted[team] === playerId ? null : playerId
      setFailed(false)
      setPicks({ ...wanted })
      void save(team)
    },
    skip() {
      writePreference(SKIPPED, [...skippedMatches(), match.id].slice(-50).join(','))
      setSkipped(true)
    },
  }
}
export type MatchVote = ReturnType<typeof createMatchVote>

/** On a first visit, check support before revealing any scores. */
export function openMatchVote(
  match: PublicMatch,
  viewerId?: string | null,
  hasRating?: () => boolean,
): MatchVote | null {
  const known = supported()
  if (
    !isDesktop() ||
    known === false ||
    match.gameMode === 'ffa' ||
    match.gameMode === '1v1' ||
    match.completedAt == null ||
    Date.now() - match.completedAt >= OPEN_FOR ||
    !viewerId ||
    !match.participants.some(player => player.playerId === viewerId) ||
    skippedMatches().includes(match.id)
  )
    return null
  const reading = readMatchVotes(match.id)
  if (known || hasRating) return createMatchVote(match, viewerId, reading, known ? undefined : hasRating)
  void reading.catch(error => console.error('The votes of a match could not be read', error))
  return null
}
