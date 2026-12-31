import type { AnalysisSubject, AnalysisView } from './analysis-view'
import type { CivupPostgameReport } from '@civup/analyzer/postgame'
import type { PublicMatch, PublicMatchOutcome } from '@civup/session/public-statistics'
import { playerRatingLabels } from '@civup/analyzer/postgame'
import { t } from './i18n'

/** How a recorded game ended, as the game reported it on this computer. */
export interface GameEnding {
  at: number
  turn: number | null
  concession: boolean
  victoryType: string | null
  player: number | null
  team: number | null
  losingTeam: number | null
  winningTeam: number | null
  slots: { slot: number; team: number | null; leader: string | null }[]
}

/** What this computer saw of a CivUp match while it was played. */
export interface MatchRecording {
  ending: GameEnding | null
  /** When and on which turn the game was last seen. */
  at: number
  turn: number | null
  /** Nothing the game reported was missed. */
  complete: boolean
}

type VictoryType = Extract<PublicMatchOutcome, { type: 'victory' }>['victoryType']

const VICTORIES: Record<string, VictoryType> = {
  VICTORY_TECHNOLOGY: 'science',
  VICTORY_CULTURE: 'culture',
  VICTORY_CONQUEST: 'domination',
  VICTORY_RELIGIOUS: 'religious',
  VICTORY_DIPLOMATIC: 'diplomatic',
  VICTORY_SCORE: 'score',
}
const MINUTE = 60_000
/** A game last seen longer than this before the result was reported may have gone on without this player. */
const LEFT_EARLY = 10 * MINUTE

export function outcomeLabel(outcome: PublicMatchOutcome) {
  if (outcome.type === 'concession') return t('stats_outcome_cc')
  const labels: Record<VictoryType, () => string> = {
    science: () => t('science_victory'),
    culture: () => t('culture_victory'),
    domination: () => t('domination_victory'),
    religious: () => t('religious_victory'),
    diplomatic: () => t('diplomatic_victory'),
    score: () => t('score_victory'),
  }
  return labels[outcome.victoryType]()
}

const onTeam = (team: number | null | undefined): team is number => team != null && team >= 0

function endingOutcome(ending: GameEnding): PublicMatchOutcome | null {
  if (ending.concession) return { type: 'concession' }
  const victoryType = VICTORIES[ending.victoryType ?? '']
  return victoryType ? { type: 'victory', victoryType } : null
}

function winningSlots(ending: GameEnding) {
  const teams = [...new Set(ending.slots.map(slot => slot.team))].filter(onTeam)
  const winner = ending.slots.find(slot => slot.slot === ending.player)
  let team = ending.concession ? ending.winningTeam : winner ? winner.team : ending.team
  if (ending.concession && !onTeam(team) && teams.length === 2 && teams.includes(ending.losingTeam ?? -1))
    team = teams.find(value => value !== ending.losingTeam) ?? null
  if (onTeam(team)) return ending.slots.filter(slot => slot.team === team).map(slot => slot.slot)
  return !ending.concession && winner ? [winner.slot] : []
}

/** The same leaders in the same slots, on the last recorded turn, around the time of the last save. */
function sameGame(ending: GameEnding, report: CivupPostgameReport, newestSaveAt: number) {
  const last = report.coverage.turns.at(-1)
  if (last == null || ending.turn == null || ending.turn < last || ending.turn > last + 1) return false
  if (ending.at < newestSaveAt - MINUTE || ending.at > newestSaveAt + 120 * MINUTE) return false
  const known = report.players.flatMap(({ slot, identities }) => {
    const leader = identities[0]?.leader || report.pace?.players.find(entry => entry.slot === slot)?.leader
    return leader ? [{ slot, leader }] : []
  })
  return (
    known.length > 1 &&
    known.every(({ slot, leader }) => ending.slots.find(entry => entry.slot === slot)?.leader === leader)
  )
}

export function confirmedEnding(report: CivupPostgameReport, endings: readonly GameEnding[], newestSaveAt: unknown) {
  if (typeof newestSaveAt !== 'number') return null
  const found = endings
    .filter(ending => endingOutcome(ending) && sameGame(ending, report, newestSaveAt))
    .toSorted((a, b) => Number(b.concession) - Number(a.concession) || b.at - a.at)[0]
  return found && { slots: winningSlots(found), outcome: endingOutcome(found)! }
}

/** Adds who won and how, when a recorded ending clearly belongs to this game. */
export function withEnding(
  view: AnalysisView,
  report: CivupPostgameReport,
  endings: readonly GameEnding[],
  newestSaveAt: unknown,
): AnalysisView {
  const found = confirmedEnding(report, endings, newestSaveAt)
  if (!found) return view
  const { slots } = found
  const winners = view.subjects.filter(subject => subject.slot != null && slots.includes(subject.slot))
  if (!winners.length || winners.length === view.subjects.length) return view
  const others = view.subjects.filter(subject => !winners.includes(subject))
  const twoSides = others.length === 1 || (onTeam(others[0]!.team) && others.every(row => row.team === others[0]!.team))
  for (const subject of winners) subject.placement = 1
  if (twoSides) for (const subject of others) subject.placement = 2
  return { ...view, outcome: found.outcome }
}

export const confirmedWinners = (match: PublicMatch) => match.participants.filter(player => player.placement === 1)

/** The victory this computer saw, or a concession when it followed the game to its end without one. */
export function recordedOutcome(
  match: PublicMatch,
  recording: MatchRecording | null,
  lastTurn: number | null,
  leaderType: (leaderId: string | null) => string | null | undefined,
): PublicMatchOutcome | null {
  const winners = confirmedWinners(match)
  if (!winners.length || !recording) return null
  const { ending } = recording
  if (ending) {
    const leaders = winners.map(player => leaderType(player.leaderId))
    if (leaders.includes(undefined)) return null
    const slots = winningSlots(ending)
    const seen = ending.slots.filter(slot => slots.includes(slot.slot)).map(slot => slot.leader)
    const known = !leaders.includes(null) && seen.length > 0
    if (known && (seen.length !== leaders.length || !leaders.every(leader => seen.includes(leader!)))) return null
    return endingOutcome(ending)
  }
  if (!recording.complete || recording.turn == null || match.completedAt == null) return null
  if (lastTurn != null && recording.turn < lastTurn) return null
  return recording.at >= match.completedAt - LEFT_EARLY ? { type: 'concession' } : null
}

/** The recorded game with its CivUp match's confirmed winner, or null when the two don't line up. */
export function withMatchResult(
  view: AnalysisView,
  report: CivupPostgameReport,
  match: PublicMatch,
  recording: MatchRecording | null,
  leaderType: (leaderId: string) => string | null,
): AnalysisView | null {
  const placements = new Map(
    match.participants.map(player => [player.leaderId && leaderType(player.leaderId), player.placement]),
  )
  const leaderOf = (slot?: number) =>
    report.players.find(player => player.slot === slot)?.identities[0]?.leader ||
    report.pace?.players.find(player => player.slot === slot)?.leader
  const winners = view.subjects.filter(subject => placements.get(leaderOf(subject.slot) || '') === 1)
  if (!winners.length || winners.length !== confirmedWinners(match).length) return null
  const before = outcomeWinners(view)
  const agrees = before.length === winners.length && before.every(subject => winners.includes(subject))
  const outcome =
    match.outcome ??
    recordedOutcome(match, recording, report.coverage.turns.at(-1) ?? null, id => id && leaderType(id)) ??
    (agrees ? view.outcome : undefined)
  for (const subject of view.subjects) subject.placement = placements.get(leaderOf(subject.slot) || '') ?? null
  const { outcome: _recorded, ...rest } = view
  return { ...rest, ...(outcome && { outcome }) }
}

export function outcomeWinners(view: AnalysisView): AnalysisSubject[] {
  return view.subjects.filter(subject => subject.placement === 1)
}

/** Match teams can be numbered differently from teams in the save. */
export function localRating(report: CivupPostgameReport, winners: readonly (number | undefined)[]) {
  const ratings = report.ratings
  if (!ratings?.some(row => row.score != null)) return undefined
  const players = report.players.filter(p => p.classification === 'major')
  const team = players.find(p => p.slot === winners[0])?.identities[0]?.team
  const side = players.filter(p => p.identities[0]?.team === team)
  const winnerTeam = side.length === winners.length && side.every(p => winners.includes(p.slot)) ? team : null
  return { ratings, labels: playerRatingLabels(report, winnerTeam) }
}
