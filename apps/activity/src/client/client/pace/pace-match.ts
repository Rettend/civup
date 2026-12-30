import type { MatchController, SelectedMatch } from '../match-controller'
import type { BenchmarkMode, RankBand } from './types'
import type { SessionStateSnapshot } from '@civup/session'
import { invoke } from '@tauri-apps/api/core'
import { createEffect, createMemo, createSignal } from 'solid-js'
import { isCivBlitzFormatId, isRedDeathFormatId } from '@civup/game'
import { activityApiGet } from '../../lib/activity-request'
import { draftStore } from '../../stores/draft-store'
import { account } from '../account'
import { paceLeader } from '../leader-types'
import { readScoutingCached, scoutingKey, scoutingLadder } from '../scouting'
import { benchmarkMode } from './benchmarks'
import { livePace, watchLivePace } from './live-pace'
import { ownRankBand } from './rank-band'

const RETRY_MS = 15_000

interface MatchFormat {
  sessionId: string
  formatId: string
}

interface MatchFacts {
  sessionId: string
  playerId: string
  playing: boolean
  mode: BenchmarkMode | null
  rankBand: RankBand | null
}

function playsIn({ session, roster, terminalPending }: SessionStateSnapshot, playerId: string) {
  const over = !terminalPending && (session.phase === 'reported' || session.phase === 'cancelled')
  return !over && roster.some(member => member.playerId === playerId)
}

async function readMatch(sessionId: string, playerId: string, formatId: string | undefined) {
  const match = await activityApiGet<SelectedMatch>(`/api/sessions/${encodeURIComponent(sessionId)}`)
  const playing = playsIn(match, playerId)
  const ladder =
    match.session.scoutingEnabled === false
      ? null
      : scoutingLadder(match.session.mode, {
          redDeath: isRedDeathFormatId(formatId),
          civBlitz: isCivBlitzFormatId(formatId),
        })
  const key = scoutingKey([playerId], ladder)
  const scouting = playing && key ? await readScoutingCached(key) : null
  const card = scouting?.status === 'ready' ? scouting.data.items.find(item => item.player.playerId === playerId) : null
  return {
    playing,
    mode: benchmarkMode(match.session.mode),
    rankBand: ownRankBand({ modeRank: card?.rank }),
    rankFailed: scouting?.status === 'error',
  }
}

/**
 * Tells the native app what the linked match compares the player with, so the pace window knows it without any
 * match page. The native app keeps it while the main window reloads.
 */
export function sharePaceMatchWithOverlay(matches: MatchController) {
  watchLivePace()
  // Undefined until the live pace is read, null without a linked match.
  const sessionId = createMemo(() => livePace()?.sessionId)
  const playerId = createMemo(() => account()?.playerId ?? null)
  const selected = createMemo(() => {
    const value = matches.selected()
    return value && value.session.sessionId === sessionId() ? value : null
  })
  // Only the draft says whether a match counts on its own ladder. It is remembered after another lobby is opened.
  const format = createMemo((previous?: MatchFormat | null): MatchFormat | null => {
    const id = sessionId()
    const formatId = selected() ? draftStore.state?.formatId : undefined
    const kept = previous && previous.sessionId === id ? previous : null
    return id && formatId && formatId !== kept?.formatId ? { sessionId: id, formatId } : kept
  })

  const [facts, setFacts] = createSignal<MatchFacts | null>(null)
  createEffect(
    () => ({ sessionId: sessionId(), playerId: playerId(), formatId: format()?.formatId }),
    ({ sessionId, playerId, formatId }) => {
      if (!sessionId || !playerId) return
      let current = true
      let retry: ReturnType<typeof setTimeout> | undefined
      const read = async () => {
        let again = true
        try {
          const { rankFailed, ...found } = await readMatch(sessionId, playerId, formatId)
          if (!current) return
          setFacts({ sessionId, playerId, ...found })
          again = rankFailed
        } catch (error) {
          console.error('Pace match read failed', error)
        }
        if (current && again) retry = setTimeout(read, RETRY_MS)
      }
      void read()
      return () => {
        current = false
        clearTimeout(retry)
      }
    },
  )

  let sent: string | undefined
  /** The value to send as JSON, or undefined while it isn't known. */
  const wanted = createMemo(() => {
    const id = sessionId()
    const player = playerId()
    if (id === null) return 'null'
    // Signing out clears it. An account that is still loading says nothing yet.
    if (!player) return sent ? 'null' : undefined
    // The selected match updates live, so it tells at once when the player leaves or the match ends.
    const live = selected()
    if (live && !playsIn(live, player)) return 'null'
    const read = facts()
    const leader = livePace()?.leader
    if (!id || !leader || read?.sessionId !== id || read.playerId !== player) return undefined
    if (!read.playing) return 'null'
    const { mode, rankBand } = read
    return JSON.stringify({ sessionId: id, leader, mode, rankBand, leaderName: paceLeader(leader).name })
  })
  createEffect(wanted, value => {
    if (value === undefined || value === sent) return
    sent = value
    void invoke('companion_set_pace_match', { paceMatch: JSON.parse(value) }).catch(error => {
      sent = undefined
      console.error('Pace match could not be set', error)
    })
  })
}
