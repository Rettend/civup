import type { PublicLeaderboardPage } from '@civup/session/public-statistics'
import { createSignal } from 'solid-js'
import { t } from './i18n'
import { readPreference, writePreference } from './preferences'
import { readPublic } from './public-data'
import { scoreTier } from './ScoreMark'

type RankNames = Partial<Record<string, string>>

function remembered(): RankNames {
  try {
    return JSON.parse(readPreference('rank-names') ?? '{}')
  } catch {
    return {}
  }
}

const [names, setNames] = createSignal(remembered())
let requested = false

async function load() {
  requested = true
  const read = await readPublic<PublicLeaderboardPage>('/leaderboards/squad?limit=1', new AbortController().signal)
  if (read.status === 'error') requested = false
  if (read.status !== 'ready') return
  const sent = (read.data.distribution ?? []).flatMap(({ tier, label }) => (label ? [[tier, label]] : []))
  if (!sent.length) return
  const known = { ...remembered(), ...Object.fromEntries(sent) }
  setNames(known)
  writePreference('rank-names', JSON.stringify(known))
}

/** The rank one game's score matches, such as "Played at Elite level". Null until the server's rank names are known. */
export function gameLevel(score: number) {
  if (!requested) void load()
  const rank = names()[scoreTier(score)]
  return rank ? t('stats_rating_level', { rank }) : null
}
