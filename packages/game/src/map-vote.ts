import type { GameMode } from './types.ts'
import { isTeamMode } from './mode.ts'
import { createSeededRandom } from './random.ts'

export const MAP_TYPE_IDS = ['standard', 'east-vs-west', 'close-teammates', 'random'] as const
export type MapTypeId = (typeof MAP_TYPE_IDS)[number]

export const MAP_SCRIPT_IDS = [
  'pangaea-ultima',
  'pangaea-ultima-no-wrap',
  'mesopotamia',
  'seven-seas',
  'rich-highlands',
  'rich-riverlands',
  'lakes',
  'tilted-axis',
  'primordial',
  'inland-sea',
  'continents',
  'random',
  'pangaea',
] as const
export type MapScriptId = (typeof MAP_SCRIPT_IDS)[number]

export type MapVotePosition = Exclude<MapTypeId, 'random'>

const both = ['east-vs-west', 'close-teammates'] as const
const extraPositions = {
  'random': [],
  'pangaea-ultima': both,
  'pangaea-ultima-no-wrap': both,
  'mesopotamia': both,
  'seven-seas': [],
  'rich-highlands': both,
  'rich-riverlands': both,
  'lakes': ['close-teammates'],
  'tilted-axis': [],
  'primordial': [],
  'inland-sea': both,
  'continents': both,
  'pangaea': both,
} as const satisfies Record<MapScriptId, readonly MapVotePosition[]>

type ExtraPosition<M extends MapScriptId> = (typeof extraPositions)[M][number]
export type MapVoteMapId = MapScriptId | { [M in MapScriptId]: `${M}-${ExtraPosition<M>}` }[MapScriptId]

export interface MapVotePositionOption {
  id: MapVotePosition
  name: string
  badge: string
}

export interface MapTypeOption {
  id: MapTypeId
  name: string
  description: string
}

export interface MapScriptOption {
  id: MapScriptId
  name: string
  hint?: string
  imageUrl?: string
  icon?: string
}

export interface MapVoteMapOption {
  id: MapVoteMapId
  name: string
  mapType: MapTypeId
  mapScript: MapScriptId
  badgeLeft?: string
  badgeRight?: string
  imageUrl?: string
  icon?: string
}

export interface MapVotePick {
  map: MapScriptId
  position: MapVotePosition
}

export interface MapVoteSelection {
  maps: MapVotePick[]
}

export interface RevealedMapVoteSeatBallot extends MapVoteSelection {
  seatIndex: number
  confirmed: boolean
}

export interface RankedChoiceTieBreak<T extends string> {
  rule: 'original-first-choice' | 'total-mentions' | 'seeded-random'
  candidates: T[]
  chosenId: T
}

export interface RankedChoiceRoundTally<T extends string> {
  id: T
  votes: number
}

export interface RankedChoiceRound<T extends string> {
  round: number
  tallies: RankedChoiceRoundTally<T>[]
  activeBallotCount: number
  majorityThreshold: number
  eliminatedId: T | null
  winnerId: T | null
  tieBreak: RankedChoiceTieBreak<T> | null
}

export interface ResolvedMapVoteResult {
  mapType: Exclude<MapTypeId, 'random'>
  mapScript: Exclude<MapScriptId, 'random'>
  positionTally?: { position: MapVotePosition; votes: number }[]
  winningSeatCount: number
  seed: string
  mapTypeWinner: MapTypeId
  mapScriptWinner: MapScriptId
  mapTypeRounds: RankedChoiceRound<MapTypeId>[]
  mapScriptRounds: RankedChoiceRound<MapScriptId>[]
  resolvedRandomMapType: Exclude<MapTypeId, 'random'> | null
  resolvedRandomMapScript: Exclude<MapScriptId, 'random'> | null
}

export type MapVotePhase = 'idle' | 'voting' | 'reveal' | 'done'

export interface MapVoteSnapshot {
  enabled: boolean
  supported: boolean
  phase: MapVotePhase
  endsAt: number | null
  selection: MapVoteSelection | null
  teammatePicks?: Record<number, MapVotePick[]>
  hasConfirmed: boolean
  confirmedSeatIndices: number[]
  revealedVotes: RevealedMapVoteSeatBallot[] | null
  result: ResolvedMapVoteResult | null
}

interface LegacyMapVoteSelection {
  mapType?: unknown
  mapTypes?: unknown
  mapScripts?: unknown
  maps?: unknown
}

interface RankedChoiceResolution<T extends string> {
  winnerId: T
  rounds: RankedChoiceRound<T>[]
  finalVotes: number
}

export const MAP_VOTE_VOTING_DURATION_MS = 90_000
export const MAP_VOTE_REVEAL_DURATION_MS = 10_000
export const MAP_VOTE_VOTING_DURATION_SECONDS = MAP_VOTE_VOTING_DURATION_MS / 1000
export const MAP_VOTE_REVEAL_DURATION_SECONDS = MAP_VOTE_REVEAL_DURATION_MS / 1000
export const MAX_MAP_VOTE_MAP_PICKS = 3
export const MAX_MAP_VOTE_MAP_TYPE_PICKS = MAP_TYPE_IDS.length
export const MAX_MAP_VOTE_MAP_SCRIPT_PICKS = MAX_MAP_VOTE_MAP_PICKS

export const MAP_TYPES: readonly MapTypeOption[] = [
  { id: 'standard', name: 'Standard', description: 'Teams scattered across the map' },
  { id: 'east-vs-west', name: 'East vs West', description: 'Teams on opposite sides' },
  { id: 'close-teammates', name: 'Close teammates', description: 'Teammates start near each other' },
  { id: 'random', name: 'Random', description: 'Picks one at random' },
]

export const MAP_SCRIPTS: readonly MapScriptOption[] = [
  { id: 'pangaea-ultima', name: 'Pangaea Ultima', hint: 'Wrap', imageUrl: '/assets/maps/Map_Pangaea_Ultima.webp' },
  {
    id: 'pangaea-ultima-no-wrap',
    name: 'Pangaea Ultima',
    hint: 'No Wrap',
    imageUrl: '/assets/maps/Map_Pangaea_Ultima.webp',
  },
  { id: 'mesopotamia', name: 'Mesopotamia', imageUrl: '/assets/maps/Map_Mesopotamia.webp' },
  { id: 'seven-seas', name: 'Seven Seas', imageUrl: '/assets/maps/Map_Seven_Seas.webp' },
  { id: 'rich-highlands', name: 'Rich Highlands', imageUrl: '/assets/maps/Map_Rich_Highlands.webp' },
  { id: 'rich-riverlands', name: 'Rich Riverlands', imageUrl: '/assets/maps/Map_Rich_Riverlands.webp' },
  { id: 'lakes', name: 'Lakes', imageUrl: '/assets/maps/Map_Lakes.webp' },
  { id: 'tilted-axis', name: 'Tilted Axis', imageUrl: '/assets/maps/Map_Tilted_Axis.webp' },
  { id: 'primordial', name: 'Primordial', imageUrl: '/assets/maps/Map_Primodial.webp' },
  { id: 'inland-sea', name: 'Inland Sea', imageUrl: '/assets/maps/Map_Inland_Sea.webp' },
  { id: 'continents', name: 'Continents', imageUrl: '/assets/maps/Map_Continents.webp' },
  { id: 'random', name: 'Random', icon: 'i-ph-dice-five-bold' },
  { id: 'pangaea', name: 'Pangaea', imageUrl: '/assets/maps/Map_Pangaea.webp' },
]

export const MAP_TYPE_BY_ID: Record<MapTypeId, MapTypeOption> = Object.fromEntries(
  MAP_TYPES.map(option => [option.id, option]),
) as Record<MapTypeId, MapTypeOption>

export const MAP_SCRIPT_BY_ID: Record<MapScriptId, MapScriptOption> = Object.fromEntries(
  MAP_SCRIPTS.map(option => [option.id, option]),
) as Record<MapScriptId, MapScriptOption>

export const MAP_VOTE_POSITIONS: readonly MapVotePositionOption[] = [
  { id: 'standard', name: MAP_TYPE_BY_ID.standard.name, badge: 'Stnd' },
  { id: 'east-vs-west', name: MAP_TYPE_BY_ID['east-vs-west'].name, badge: 'EvW' },
  { id: 'close-teammates', name: MAP_TYPE_BY_ID['close-teammates'].name, badge: 'Close' },
]

const tiles = (Object.keys(extraPositions) as MapScriptId[]).map(id => {
  const { name, hint, imageUrl, icon } = MAP_SCRIPT_BY_ID[id]
  return {
    id,
    name,
    mapScript: id,
    mapType: id === 'random' ? 'random' : 'standard',
    badgeLeft: hint,
    imageUrl,
    icon,
  } as const
})

export function getMapVoteTiles(mode: GameMode, options: { redDeath?: boolean } = {}) {
  return isMapVoteSupportedForMode(mode, options) ? tiles : []
}

export function getMapVotePositions(map: MapScriptId, mode?: GameMode): MapVotePositionOption[] {
  const supported: readonly MapVotePosition[] = extraPositions[map]
  return MAP_VOTE_POSITIONS.filter(({ id }) => {
    if (id === 'standard') return true
    if (mode === 'ffa' || !supported.includes(id)) return false
    return id !== 'close-teammates' || mode !== '1v1'
  })
}

export const MAP_VOTE_MAPS: readonly MapVoteMapOption[] = tiles.flatMap(tile =>
  getMapVotePositions(tile.id).map(({ id, badge }) =>
    id === 'standard'
      ? tile
      : {
          ...tile,
          id: `${tile.id}-${id}` as MapVoteMapId,
          mapType: id,
          badgeRight: badge,
        },
  ),
)
export const MAP_VOTE_MAP_IDS: readonly MapVoteMapId[] = MAP_VOTE_MAPS.map(option => option.id)

export const MAP_VOTE_MAP_BY_ID: Record<MapVoteMapId, MapVoteMapOption> = Object.fromEntries(
  MAP_VOTE_MAPS.map(option => [option.id, option]),
) as Record<MapVoteMapId, MapVoteMapOption>

const MAP_VOTE_MAP_ID_BY_RESULT = Object.fromEntries(
  MAP_VOTE_MAPS.map(option => [`${option.mapType}:${option.mapScript}`, option.id]),
) as Record<string, MapVoteMapId>

export const DEFAULT_MAP_VOTE_SELECTION: MapVoteSelection = {
  maps: [],
}

export const EMPTY_MAP_VOTE_SNAPSHOT: MapVoteSnapshot = {
  enabled: false,
  supported: false,
  phase: 'idle',
  endsAt: null,
  selection: null,
  hasConfirmed: false,
  confirmedSeatIndices: [],
  revealedVotes: null,
  result: null,
}

export function isMapTypeId(value: string | null | undefined): value is MapTypeId {
  return value != null && MAP_TYPE_IDS.includes(value as MapTypeId)
}

export function isMapScriptId(value: string | null | undefined): value is MapScriptId {
  return value != null && MAP_SCRIPT_IDS.includes(value as MapScriptId)
}

export function isMapVoteMapId(value: string | null | undefined): value is MapVoteMapId {
  return value != null && MAP_VOTE_MAP_IDS.includes(value as MapVoteMapId)
}

export function isMapVoteSupportedForMode(mode: GameMode, options: { redDeath?: boolean } = {}): boolean {
  if (options.redDeath) return false
  return mode === 'ffa' || mode === '1v1' || isTeamMode(mode)
}

export function normalizeMapVoteEnabled(
  mode: GameMode,
  enabled: boolean,
  options: { redDeath?: boolean } = {},
): boolean {
  return isMapVoteSupportedForMode(mode, options) && enabled === true
}

export function formatMapVoteResultLabel(
  mapType: MapTypeId | null | undefined,
  mapScript: MapScriptId | null | undefined,
): string {
  const scriptLabel = formatMapScriptLabel(mapScript)
  const badge = MAP_VOTE_POSITIONS.find(option => option.id === mapType)?.badge
  if (badge) return scriptLabel ? `${scriptLabel} ${badge}` : badge
  if (!scriptLabel) return mapTypeLabel(mapType)
  const typeLabel = mapTypeLabel(mapType)
  return typeLabel ? `${typeLabel} ${scriptLabel}` : scriptLabel
}

export function formatMapVoteResultTitle(
  mapType: MapTypeId | null | undefined,
  mapScript: MapScriptId | null | undefined,
): string {
  const scriptLabel = formatMapScriptLabel(mapScript)
  const typeLabel = mapTypeLabel(mapType)
  if (!scriptLabel) return typeLabel
  if (!typeLabel) return scriptLabel
  return `${scriptLabel} ${typeLabel}`
}

export function createMapVoteRng(seed: string): () => number {
  return createSeededRandom(seed)
}

export function getMapVoteMapIdForResult(
  mapType: MapTypeId | null | undefined,
  mapScript: MapScriptId | null | undefined,
): MapVoteMapId | null {
  if (mapType === 'random' || mapScript === 'random') return 'random'
  if (!mapType || !mapScript) return null
  return MAP_VOTE_MAP_ID_BY_RESULT[`${mapType}:${mapScript}`] ?? null
}

export function getMapVoteMapOptionForResult(
  mapType: MapTypeId | null | undefined,
  mapScript: MapScriptId | null | undefined,
): MapVoteMapOption | null {
  const id = getMapVoteMapIdForResult(mapType, mapScript)
  return id ? (MAP_VOTE_MAP_BY_ID[id] ?? null) : null
}

export function pickRandomMapType(rng: () => number, exclude: readonly MapTypeId[] = []): Exclude<MapTypeId, 'random'> {
  return pickRandomId<Exclude<MapTypeId, 'random'>>(
    MAP_TYPES.map(option => option.id).filter(
      (id): id is Exclude<MapTypeId, 'random'> => id !== 'random' && !exclude.includes(id),
    ),
    'standard',
    rng,
  )
}

export function pickRandomMapScript(
  rng: () => number,
  exclude: readonly MapScriptId[] = [],
): Exclude<MapScriptId, 'random'> {
  return pickRandomId<Exclude<MapScriptId, 'random'>>(
    MAP_SCRIPTS.map(option => option.id).filter(
      (id): id is Exclude<MapScriptId, 'random'> => id !== 'random' && !exclude.includes(id),
    ),
    'pangaea-ultima',
    rng,
  )
}

export function normalizeMapVoteSelection(
  selection: LegacyMapVoteSelection | null | undefined,
  mode?: GameMode,
): MapVoteSelection {
  const maps: MapVotePick[] = []
  function add(map: MapScriptId, position: unknown) {
    if (maps.some(pick => pick.map === map)) return
    const option = getMapVotePositions(map, mode).find(option => option.id === position)
    maps.push({ map, position: option?.id ?? 'standard' })
  }

  if (Array.isArray(selection?.maps)) {
    for (const pick of selection.maps) {
      if (typeof pick === 'string' && isMapVoteMapId(pick)) {
        const option = MAP_VOTE_MAP_BY_ID[pick]
        add(option.mapScript, option.mapType)
      } else if (typeof pick?.map === 'string' && isMapScriptId(pick.map)) {
        add(pick.map, pick.position)
      }
      if (maps.length === MAX_MAP_VOTE_MAP_PICKS) break
    }
  }
  if (maps.length || !selection) return { maps }

  const types = normalizeRankedIds(
    Array.isArray(selection.mapTypes) ? selection.mapTypes : [selection.mapType],
    isMapTypeId,
    MAX_MAP_VOTE_MAP_TYPE_PICKS,
  )
  const scripts = normalizeRankedIds(
    Array.isArray(selection.mapScripts) ? selection.mapScripts : [],
    isMapScriptId,
    MAX_MAP_VOTE_MAP_PICKS,
  )
  const primary = types.find(type => type !== 'random') ?? 'standard'
  if (!scripts.length && types.length) scripts.push(types[0] === 'random' ? 'random' : 'pangaea-ultima')
  for (const script of scripts) add(script, primary)
  return { maps }
}

export function isMapVoteSelectionConfirmable(
  selection: MapVoteSelection | LegacyMapVoteSelection | null | undefined,
): boolean {
  if (selection == null) return false
  const normalizedSelection = normalizeMapVoteSelection(selection)
  return normalizedSelection.maps.length > 0
}

export function resolveMapVoteWinner(
  votes: readonly (MapVoteSelection | LegacyMapVoteSelection)[],
  rng: () => number,
  seed = '',
  mode?: GameMode,
): ResolvedMapVoteResult {
  const normalizedVotes = votes.map(vote => normalizeMapVoteSelection(vote, mode))
  const mapResult = resolveRankedChoiceElection(
    normalizedVotes.map(vote => vote.maps.map(pick => pick.map)),
    tiles.map(tile => tile.id),
    'pangaea-ultima',
    rng,
  )
  const winner = mapResult.winnerId
  const mapScript = winner === 'random' ? pickRandomMapScript(rng) : winner
  const positionTally = getMapVotePositions(winner, mode).map(({ id }) => ({
    position: id,
    votes: normalizedVotes.filter(vote => vote.maps.some(pick => pick.map === winner && pick.position === id)).length,
  }))
  const maxVotes = Math.max(...positionTally.map(entry => entry.votes))
  const leaders = positionTally.filter(entry => entry.votes === maxVotes).map(entry => entry.position)
  const mapType =
    maxVotes === 0 ? 'standard' : leaders.length === 1 ? leaders[0]! : pickRandomId(leaders, 'standard', rng)

  return {
    mapType,
    mapScript,
    positionTally,
    winningSeatCount: mapResult.finalVotes,
    seed,
    mapTypeWinner: winner === 'random' ? 'random' : mapType,
    mapScriptWinner: winner,
    mapTypeRounds: [],
    mapScriptRounds: [],
    resolvedRandomMapType: winner === 'random' ? mapType : null,
    resolvedRandomMapScript: winner === 'random' ? mapScript : null,
  }
}

function normalizeRankedIds<T extends string>(
  values: readonly unknown[],
  isValid: (value: string | null | undefined) => value is T,
  limit: number,
): T[] {
  const normalized: T[] = []
  for (const value of values) {
    if (typeof value !== 'string' || !isValid(value) || normalized.includes(value)) continue
    normalized.push(value)
    if (normalized.length >= limit) break
  }
  return normalized
}

function resolveRankedChoiceElection<T extends string>(
  ballots: readonly (readonly T[])[],
  candidateIds: readonly T[],
  fallback: T,
  rng: () => number,
): RankedChoiceResolution<T> {
  const normalizedBallots = ballots
    .map(ballot => normalizeRankedCandidateBallot(ballot, candidateIds))
    .filter(ballot => ballot.length > 0)

  if (normalizedBallots.length === 0) return { winnerId: fallback, rounds: [], finalVotes: 0 }

  const candidateOrder = new Map(candidateIds.map((id, index) => [id, index]))
  const originalFirstChoiceVotes = new Map(candidateIds.map(id => [id, 0]))
  const totalMentions = new Map(candidateIds.map(id => [id, 0]))

  for (const ballot of normalizedBallots) {
    const firstChoice = ballot[0]
    if (firstChoice != null)
      originalFirstChoiceVotes.set(firstChoice, (originalFirstChoiceVotes.get(firstChoice) ?? 0) + 1)
    for (const candidateId of ballot) totalMentions.set(candidateId, (totalMentions.get(candidateId) ?? 0) + 1)
  }

  const remainingCandidateIds = candidateIds.filter(candidateId => (totalMentions.get(candidateId) ?? 0) > 0)
  if (remainingCandidateIds.length === 0) return { winnerId: fallback, rounds: [], finalVotes: 0 }

  const rounds: RankedChoiceRound<T>[] = []

  while (remainingCandidateIds.length > 0) {
    const tallies = tallyRankedChoiceRound(normalizedBallots, remainingCandidateIds)
    const roundTallies = remainingCandidateIds
      .map(id => ({ id, votes: tallies.get(id) ?? 0 }))
      .sort((left, right) => {
        if (right.votes !== left.votes) return right.votes - left.votes
        return (candidateOrder.get(left.id) ?? 0) - (candidateOrder.get(right.id) ?? 0)
      })
    const activeBallotCount = roundTallies.reduce((count, tally) => count + tally.votes, 0)
    const majorityThreshold = Math.floor(activeBallotCount / 2) + 1
    const outrightWinner = roundTallies.find(tally => tally.votes >= majorityThreshold)

    if (outrightWinner != null) {
      rounds.push({
        round: rounds.length + 1,
        tallies: roundTallies,
        activeBallotCount,
        majorityThreshold,
        eliminatedId: null,
        winnerId: outrightWinner.id,
        tieBreak: null,
      })
      return { winnerId: outrightWinner.id, rounds, finalVotes: outrightWinner.votes }
    }

    if (remainingCandidateIds.length === 1) {
      const winnerId = remainingCandidateIds[0] ?? fallback
      rounds.push({
        round: rounds.length + 1,
        tallies: roundTallies,
        activeBallotCount,
        majorityThreshold,
        eliminatedId: null,
        winnerId,
        tieBreak: null,
      })
      return { winnerId, rounds, finalVotes: tallies.get(winnerId) ?? 0 }
    }

    if (remainingCandidateIds.length === 2 && roundTallies[0]?.votes === roundTallies[1]?.votes) {
      const leftTally = roundTallies[0]!
      const rightTally = roundTallies[1]!
      const tie = breakRankedChoiceTie(
        [leftTally.id, rightTally.id],
        'winner',
        originalFirstChoiceVotes,
        totalMentions,
        rng,
      )
      const winnerVotes = tallies.get(tie.chosenId) ?? 0
      rounds.push({
        round: rounds.length + 1,
        tallies: roundTallies,
        activeBallotCount,
        majorityThreshold,
        eliminatedId: null,
        winnerId: tie.chosenId,
        tieBreak: tie.tieBreak,
      })
      return { winnerId: tie.chosenId, rounds, finalVotes: winnerVotes }
    }

    const lowestVotes = roundTallies[roundTallies.length - 1]?.votes ?? 0
    const lowestIds = roundTallies.filter(tally => tally.votes === lowestVotes).map(tally => tally.id)
    const tie =
      lowestIds.length === 1
        ? { chosenId: lowestIds[0] ?? fallback, tieBreak: null }
        : breakRankedChoiceTie(lowestIds, 'eliminate', originalFirstChoiceVotes, totalMentions, rng)

    rounds.push({
      round: rounds.length + 1,
      tallies: roundTallies,
      activeBallotCount,
      majorityThreshold,
      eliminatedId: tie.chosenId,
      winnerId: null,
      tieBreak: tie.tieBreak,
    })

    const eliminatedIndex = remainingCandidateIds.indexOf(tie.chosenId)
    if (eliminatedIndex < 0) break
    remainingCandidateIds.splice(eliminatedIndex, 1)
  }

  return { winnerId: fallback, rounds, finalVotes: 0 }
}

function normalizeRankedCandidateBallot<T extends string>(ballot: readonly T[], candidateIds: readonly T[]): T[] {
  const allowed = new Set(candidateIds)
  return ballot.filter((candidateId, index) => allowed.has(candidateId) && ballot.indexOf(candidateId) === index)
}

function tallyRankedChoiceRound<T extends string>(
  ballots: readonly (readonly T[])[],
  remainingCandidateIds: readonly T[],
): Map<T, number> {
  const remaining = new Set(remainingCandidateIds)
  const tallies = new Map<T, number>()

  for (const ballot of ballots) {
    const currentChoice = ballot.find(candidateId => remaining.has(candidateId))
    if (currentChoice == null) continue
    tallies.set(currentChoice, (tallies.get(currentChoice) ?? 0) + 1)
  }

  return tallies
}

function breakRankedChoiceTie<T extends string>(
  candidateIds: readonly T[],
  mode: 'eliminate' | 'winner',
  originalFirstChoiceVotes: ReadonlyMap<T, number>,
  totalMentions: ReadonlyMap<T, number>,
  rng: () => number,
): { chosenId: T; tieBreak: RankedChoiceTieBreak<T> } {
  const firstChoiceSorted = chooseRankedChoiceCandidates(
    candidateIds,
    candidateId => originalFirstChoiceVotes.get(candidateId) ?? 0,
    mode,
  )
  if (firstChoiceSorted.length === 1) {
    return {
      chosenId: firstChoiceSorted[0]!,
      tieBreak: { rule: 'original-first-choice', candidates: [...candidateIds], chosenId: firstChoiceSorted[0]! },
    }
  }

  const totalMentionSorted = chooseRankedChoiceCandidates(
    firstChoiceSorted,
    candidateId => totalMentions.get(candidateId) ?? 0,
    mode,
  )
  if (totalMentionSorted.length === 1) {
    return {
      chosenId: totalMentionSorted[0]!,
      tieBreak: { rule: 'total-mentions', candidates: [...candidateIds], chosenId: totalMentionSorted[0]! },
    }
  }

  const chosenId = pickRandomId(totalMentionSorted, totalMentionSorted[0]!, rng)
  return {
    chosenId,
    tieBreak: { rule: 'seeded-random', candidates: [...candidateIds], chosenId },
  }
}

function chooseRankedChoiceCandidates<T extends string>(
  candidateIds: readonly T[],
  metric: (candidateId: T) => number,
  mode: 'eliminate' | 'winner',
): T[] {
  if (candidateIds.length === 0) return []
  const targetMetric = candidateIds.reduce(
    (current, candidateId) => {
      const nextMetric = metric(candidateId)
      if (current == null) return nextMetric
      return mode === 'eliminate' ? Math.min(current, nextMetric) : Math.max(current, nextMetric)
    },
    null as number | null,
  )
  return candidateIds.filter(candidateId => metric(candidateId) === targetMetric)
}

function formatMapScriptLabel(mapScript: MapScriptId | null | undefined): string {
  const scriptOption = mapScript ? MAP_SCRIPT_BY_ID[mapScript] : null
  const scriptName = scriptOption?.name ?? ''
  if (!scriptName) return ''
  return scriptOption?.hint ? `${scriptName} (${scriptOption.hint})` : scriptName
}

function mapTypeLabel(mapType: MapTypeId | null | undefined): string {
  if (!mapType) return ''
  return MAP_TYPE_BY_ID[mapType]?.name ?? mapType
}

function pickRandomId<T extends string>(pool: readonly T[], fallback: T, rng: () => number): T {
  if (pool.length === 0) return fallback
  const index = Math.max(0, Math.min(pool.length - 1, Math.floor(rng() * pool.length)))
  return pool[index] ?? fallback
}
