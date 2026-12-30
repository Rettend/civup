import type {
  PublicDraftSelection,
  PublicDraftSummary,
  PublicMatch,
  PublicMatchOutcome,
} from '@civup/session/public-statistics'
import { getMapVoteMapIdForResult, isMapTypeId, isMapScriptId, parseGameSettingsAgreement } from '@civup/game'

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function id(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_-]{1,128}$/i.test(value)
}

const VICTORY_TYPES = ['science', 'culture', 'domination', 'religious', 'diplomatic', 'score'] as const

/** Null without a confirmed winner, or when the recorded ending names other winners. */
function matchOutcome(value: unknown, winnerIds: readonly string[]): PublicMatchOutcome | null {
  if (!object(value) || !winnerIds.length) return null
  if (value.winners !== undefined) {
    const winners: unknown[] = Array.isArray(value.winners) ? value.winners : []
    if (winners.length !== winnerIds.length || !winnerIds.every(playerId => winners.includes(playerId))) return null
  }
  if (value.type === 'concession') return { type: 'concession' }
  const victoryType = VICTORY_TYPES.find(type => type === value.victoryType)
  return value.type === 'victory' && victoryType ? { type: 'victory', victoryType } : null
}

export function publicMatchContext(
  draftData: string | null,
  playerIds: readonly string[],
  winnerIds: readonly string[] = [],
): Pick<
  PublicMatch,
  'playType' | 'ruleset' | 'gameSettings' | 'resolvedMap' | 'draft' | 'outcome' | 'leaderDataVersion'
> {
  let parsed: unknown
  try {
    parsed = draftData ? JSON.parse(draftData) : null
  } catch {
    parsed = null
  }
  const data = object(parsed) ? parsed : {}
  const settings = parseGameSettingsAgreement(data.gameSettings)
  const gameSettings = settings.ok ? settings.value : null
  const playType = object(data.gameSettings) ? data.gameSettings.playType : null
  const vote = object(data.mapVoteResult) ? data.mapVoteResult : null
  const map = vote ?? gameSettings?.values
  const resolvedMap =
    map &&
    typeof map.mapType === 'string' &&
    isMapTypeId(map.mapType) &&
    map.mapType !== 'random' &&
    typeof map.mapScript === 'string' &&
    isMapScriptId(map.mapScript) &&
    map.mapScript !== 'random'
      ? {
          mapType: map.mapType,
          mapScript: map.mapScript,
          mapId: getMapVoteMapIdForResult(map.mapType, map.mapScript),
          source: vote ? ('vote' as const) : ('agreement' as const),
        }
      : null
  const state = object(data.state) ? data.state : null
  const seats = state && Array.isArray(state.seats) && state.seats.length <= 24 ? state.seats : []
  const seatPlayer = (index: unknown): string | null => {
    if (!Number.isInteger(index) || (index as number) < 0) return null
    const seat: unknown = seats[index as number]
    return object(seat) && typeof seat.playerId === 'string' && playerIds.includes(seat.playerId) ? seat.playerId : null
  }
  const selections = (values: unknown): PublicDraftSelection[] | null => {
    if (!Array.isArray(values) || values.length > 500) return null
    const result: PublicDraftSelection[] = []
    for (const entry of values as unknown[]) {
      if (
        !object(entry) ||
        !id(entry.civId) ||
        !Number.isSafeInteger(entry.stepIndex) ||
        (entry.stepIndex as number) < 0
      )
        return null
      result.push({ leaderId: entry.civId, playerId: seatPlayer(entry.seatIndex), step: entry.stepIndex as number })
    }
    return result
  }
  const draft: PublicDraftSummary | null =
    state && (id(state.formatId) || Array.isArray(state.bans) || Array.isArray(state.picks))
      ? {
          formatId: id(state.formatId) ? state.formatId : null,
          bans: selections(state.bans),
          picks: selections(state.picks),
        }
      : null
  const outcome = matchOutcome(data.outcome, winnerIds)
  return {
    ...(outcome && { outcome }),
    playType: playType === 'normal' || playType === 'ranked' ? playType : null,
    ruleset: gameSettings?.ruleset ?? (data.redDeath === true ? 'red-death' : null),
    gameSettings,
    resolvedMap,
    draft,
    leaderDataVersion:
      data.leaderDataVersion === 'live' || data.leaderDataVersion === 'beta' ? data.leaderDataVersion : null,
  }
}
