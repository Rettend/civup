import type { SessionRecord } from '../session-runtime/session-record.ts'
import type {
  AllianceId,
  GameMode,
  GameSettingsAgreement,
  GameSettingsValues,
  HutTypeId,
  MapScriptId,
  ResolvedMapVoteResult,
} from '@civup/game'
import { draftLeaderType } from '@civup/civ6-mod'
import {
  ALLIANCE_OPTIONS,
  DEFAULT_GAME_SETTINGS_PRESET_ID,
  getGameSettingsPreset,
  getLeaders,
  getPresetRules,
  getRankedMapSize,
  HUT_FREQUENCY_OPTIONS,
  HUT_TYPE_OPTIONS,
  parseGameSettingsAgreement,
  teamCount,
  teamSize,
} from '@civup/game'
import { ArchiveError, archiveHash } from './game-archive-policy.ts'
import { getMapVoteResultFromDraftData } from './match/draft-data.ts'

const maps: Record<MapScriptId, string | null> = {
  'pangaea-ultima': 'pangaea_ultima.lua',
  'pangaea-ultima-no-wrap': 'pangaea_ultima.lua',
  'mesopotamia': 'mesopotamia.lua',
  'seven-seas': 'Seven_Seas.lua',
  'rich-highlands': 'rich_highlands_xp2.lua',
  'rich-riverlands': 'rich_riverlands.lua',
  'lakes': 'Lakes.lua',
  'tilted-axis': 'Tilted_Axis.lua',
  'primordial': 'Primordial.lua',
  'inland-sea': 'InlandSea.lua',
  'continents': 'Continents.lua',
  'pangaea': 'Pangaea.lua',
  'random': null,
}
const huts: Record<HutTypeId, string> = {
  'builders': 'BUILDER',
  'civics': 'CIVIC',
  'diplomatic-favor': 'FAVOR',
  'envoys': 'ENVOY',
  'eurekas': 'EUREKA',
  'experience': 'EXPERIENCE',
  'faith': 'FAITH',
  'gold': 'GOLD',
  'governor-titles': 'GOVERNOR',
  'healing': 'HEAL',
  'inspirations': 'INSPIRATIONS',
  'population': 'POPULATION',
  'relics': 'RELIC',
  'scouts': 'SCOUT',
  'settlers': 'SETTLER',
  'strategic-resources': 'STRATEGIC',
  'technologies': 'TECH',
  'traders': 'TRADER',
}
const timers = ['competitive', 'off', 'insane', 'civlan-cwc-2025', 'moderate', 'casual', 'blitz', '2vi2-hot']
/** Positions in MPH's preset list. The default one has its own pair for duels and teams. */
const presets: Record<string, number> = {
  'cwc': 1,
  'cpl-ffa': 2,
  'civfr-squadron': 3,
  'cpl-premier': 4,
  'royal-rumble': 5,
  'civfr-ffa': 6,
  'clc': 7,
  [DEFAULT_GAME_SETTINGS_PRESET_ID]: 9,
  'cpl-goat': 10,
}
type Scalar = number | string | boolean
interface Target {
  field: keyof GameSettingsValues | 'ruleset' | 'preset' | 'huts' | 'alliances'
  parameter: string | null
  value: Scalar | null
  display: Scalar
}

function targets(
  v: GameSettingsValues,
  preset: { value: number; label: string } | null,
  alliances: Record<AllianceId, boolean> | null,
) {
  const result: Target[] = []
  function set(
    field: Target['field'],
    parameter: string | null,
    value: Scalar | null,
    display: Scalar | null | undefined = value,
  ) {
    if (display != null) result.push({ field, parameter, value, display })
  }
  function option(field: keyof GameSettingsValues, parameter: string, options: string[], offset = 0) {
    const value = v[field]
    if (typeof value !== 'string') return
    const index = options.indexOf(value)
    set(field, parameter, index < 0 ? null : index + offset, value)
  }
  set('ruleset', 'Ruleset', 'RULESET_EXPANSION_2', 'Gathering Storm')
  // The preset changes the map and many other settings, so the agreed values follow it.
  if (preset) set('preset', 'MPH_PRESET', preset.value, preset.label)
  if (v.mapScript) set('mapScript', maps[v.mapScript] ? 'Map' : null, maps[v.mapScript], v.mapScript)
  if (v.mapSize) set('mapSize', 'MapSize', `MAPSIZE_${v.mapSize.toUpperCase()}`, v.mapSize)
  if (v.speed) set('speed', 'GameSpeeds', `GAMESPEED_${v.speed.toUpperCase()}`, v.speed)
  if (v.startingEra) set('startingEra', 'GameStartEra', `ERA_${v.startingEra.toUpperCase()}`, v.startingEra)
  if (v.barbarians != null) set('barbarians', 'NoBarbarians', !v.barbarians, v.barbarians)
  for (const [field, id] of [
    ['scoreVictory', 'SCORE'],
    ['scienceVictory', 'TECHNOLOGY'],
    ['dominationVictory', 'CONQUEST'],
    ['cultureVictory', 'CULTURE'],
    ['diplomaticVictory', 'DIPLOMATIC'],
    ['religiousVictory', 'RELIGIOUS'],
  ] as const)
    if (v[field] != null) set(field, `VICTORY_${id}`, v[field])
  option('turnTimer', 'CPL_SMARTTIMER', timers)
  if (v.turnTimer === 'off') set('turnTimer', 'TurnTimerType', 'TURNTIMER_NONE', 'off')
  if (v.bcy) set('bcy', 'BBCC_SETTING_YIELD', v.bcy === 'max' ? 2 : 0, v.bcy)
  option('ridges', 'BBS_RIDGES', ['standard', 'classic', 'large-opening', 'impenetrable'])
  option('settlerCapture', 'SettlersConfig', ['capture', 'sent-home'], -1)
  option('seaLevel', 'SeaLevel', ['low', 'standard', 'high', 'random'], 1)
  if (v.disasterLevel != null) set('disasterLevel', 'Realism', v.disasterLevel)
  if (v.mapScript === 'pangaea-ultima-no-wrap') set('wraparound', 'BBMWraparound', 2, 'disabled')
  else if (v.wraparound == null && v.resolvedWraparound != null)
    set('wraparound', 'BBMWraparound', v.resolvedWraparound ? 1 : 2, v.resolvedWraparound ? 'enabled' : 'disabled')
  else option('wraparound', 'BBMWraparound', ['map-default', 'enabled', 'disabled'])
  if (v.mapType === 'east-vs-west') set('teamSpawns', 'BBM_Team_Spawn', 1, v.mapType)
  else if (v.mapType === 'close-teammates') set('teamSpawns', 'BBM_Team_Spawn', 2, v.mapType)
  else if (v.teamSpawns) option('teamSpawns', 'BBM_Team_Spawn', ['standard', 'east-vs-west', 'teams'])
  else if (v.mapType === 'standard') set('teamSpawns', 'BBM_Team_Spawn', 0, v.mapType)
  const frequency = v.hutFrequencyMultiplier
  if (frequency != null || v.hutTypes)
    set('huts', 'NoGoodyHuts', frequency === 0 || v.hutTypes?.length === 0, frequency !== 0 && v.hutTypes?.length !== 0)
  if (frequency !== 0 && v.hutTypes?.length !== 0) {
    if (frequency != null) {
      set(
        'hutFrequencyMultiplier',
        'SailorGC_Frequency',
        HUT_FREQUENCY_OPTIONS.some(n => n === frequency) ? frequency * 100 : null,
        frequency,
      )
    }
    if (v.hutTypes) {
      for (const { id, label } of HUT_TYPE_OPTIONS)
        set('hutTypes', `SailorGC_${huts[id]}`, v.hutTypes.includes(id), label)
    }
  }
  if (alliances) for (const { id, label } of ALLIANCE_OPTIONS) set('alliances', `Alliance_${label}`, alliances[id], id)
  for (const field of ['cityStates', 'bannedWonders', 'bannedPantheons'] as const)
    if (v[field] != null) set(field, null, null, v[field].length)

  if (v.cityStateCount != null) set('cityStateCount', 'CityStateCount', v.cityStateCount)
  return result
}

interface Player {
  playerId: string
  team: number | null
  civId: string | null
  displayName?: string | null
  steamHash?: string | null
}

export function lobbyRecipe(
  mode: GameMode,
  slots: (string | null)[],
  players: Player[],
  agreement: GameSettingsAgreement,
  vote?: Pick<ResolvedMapVoteResult, 'mapScript' | 'mapType'> | null,
  version: 'live' | 'beta' = 'live',
) {
  const byId = new Map(players.map(p => [p.playerId, p]))
  const ids = slots.filter(id => id != null)
  if (
    agreement.ruleset !== 'standard' ||
    agreement.schemaVersion !== 1 ||
    ids.length < 2 ||
    ids.length > 12 ||
    ids.length !== players.length ||
    byId.size !== ids.length ||
    new Set(ids).size !== ids.length
  )
    return null
  const teams = teamCount(mode, ids.length)
  const size = teamSize(mode) ?? 1
  const leaders = getLeaders(version)
  const seats = []
  for (const [lobbySlot, playerId] of slots.entries()) {
    if (playerId == null) continue
    const p = byId.get(playerId)
    const team: number | null = teams ? Math.floor(seats.length / size) : null
    if (!p || p.team !== team || (team != null && team >= teams)) return null
    const position: number = seats.length % size
    seats.push({
      lobbySlot,
      draftSeat: team == null ? seats.length : position * teams + team,
      team,
      playerId,
      displayName: p.displayName ?? null,
      steamHash: p.steamHash ?? null,
      leaderType: p.civId ? draftLeaderType(p.civId) : null,
      leaderName: leaders.find(l => l.id === p.civId)?.name ?? null,
    })
  }
  const values = { ...agreement.values }
  if (vote) {
    values.mapScript = vote.mapScript
    values.mapType = vote.mapType
    values.teamSpawns = vote.mapType
  }
  const preset = getGameSettingsPreset(agreement.preset?.id)
  const rules = getPresetRules(preset?.id, mode)
  if (rules) {
    values.mapScript ??= rules.mapScript
    values.seaLevel ??= rules.seaLevel
  }
  const presetValue =
    preset && (preset.id === DEFAULT_GAME_SETTINGS_PRESET_ID && mode === '1v1' ? 8 : presets[preset.id])
  if (presetValue) values.mapSize ??= getRankedMapSize(ids.length)
  return {
    settingsRevision: agreement.revision,
    preset: agreement.preset ?? null,
    ranked: agreement.playType === 'ranked',
    settings: targets(
      values,
      presetValue ? { value: presetValue, label: preset.label } : null,
      rules ? rules.alliances : null,
    ),
    seats,
  }
}

/** What the players' apps share about one match's Civ lobby. Kept beside the session, so older servers ignore it. */
export interface CivLobbyState {
  matchId: string
  /** Changes with the seat order and each Apply. */
  version: number
  /** Changes with everything, so apps know when to read again. */
  revision: number
  applied: boolean
  /** The lobby the host applied this to, as named by their app. Another lobby needs its own Apply. */
  lobby?: string | null
  appliedAt?: number
  order: string[]
  /** The draft team assigned to Team 2 in Civ. Older orders keep their original slots and teams. */
  layout?: { teamTwo: number | null }
  people: Record<string, { hash: string; app: boolean; picked: boolean }>
}

export interface CivLobbyStore {
  read: () => Promise<CivLobbyState | null>
  write: (state: CivLobbyState) => Promise<void>
}

type Recipe = NonNullable<ReturnType<typeof lobbyRecipe>>

const APPLIED_MS = 30 * 60_000

const snakes = [
  [1, 2],
  [1, 2, 2, 1],
  [1, 2, 2, 1, 1, 2],
  [1, 2, 2, 1, 2, 1, 1, 2],
  [1, 2, 2, 1, 2, 1, 1, 2, 1, 2],
  [1, 2, 2, 1, 2, 1, 1, 2, 2, 1, 1, 2],
  [1, 2, 3, 3, 2, 1],
  [1, 2, 3, 4, 4, 3, 2, 1],
]

function civTeam(team: number | null, teamTwo?: number | null) {
  if (teamTwo == null) return team
  return team === teamTwo ? 1 : team === 1 ? teamTwo : team
}

function defaultPlaces(seats: Recipe['seats'], hostId: string) {
  const host = seats.find(seat => seat.playerId === hostId)
  if (!host || seats.length < 2) return null
  const others = seats.filter(seat => seat !== host)
  if (host.team == null) {
    const order = others.map(seat => seat.playerId)
    order.splice(1, 0, hostId)
    return { order, layout: { teamTwo: null } }
  }
  const teamTwo = host.team
  const teams = Map.groupBy([host, ...others], seat => civTeam(seat.team, teamTwo))
  const snake = snakes.find(order => order.length === seats.length && Math.max(...order) === teams.size)
  if (!snake) return null
  const order = []
  for (const number of snake) {
    const seat = teams.get(number - 1)?.shift()
    if (!seat) return null
    order.push(seat.playerId)
  }
  return { order, layout: { teamTwo } }
}

export function civLobbyState(
  seats: Recipe['seats'],
  matchId: string,
  hostId: string,
  saved?: CivLobbyState | null,
): CivLobbyState {
  const ids = seats.map(seat => seat.playerId)
  const state = saved?.matchId === matchId ? saved : null
  const applied = state?.applied === true && Date.now() - (state.appliedAt ?? 0) < APPLIED_MS
  const kept = state?.order.length === ids.length && ids.every(id => state.order.includes(id))
  const places = kept ? state : defaultPlaces(seats, hostId)
  return {
    matchId,
    version: state?.version ?? 0,
    revision: state?.revision ?? 0,
    applied,
    lobby: applied ? (state.lobby ?? null) : null,
    appliedAt: applied ? state.appliedAt : 0,
    order: places?.order ?? ids,
    layout: places?.layout,
    people: Object.fromEntries(Object.entries(state?.people ?? {}).filter(([id]) => ids.includes(id))),
  }
}

/** Seats keep their leader and team; only the place in Civ follows the saved order. */
export function withCivLobby(seats: Recipe['seats'], state: CivLobbyState) {
  // Reserve the first two places even if the draft had an empty slot there.
  const places = seats.map((seat, index) => (state.layout && index < 2 ? index : seat.lobbySlot))
  return seats.map(seat => {
    const person = state.people[seat.playerId]
    return {
      ...seat,
      team: civTeam(seat.team, state.layout?.teamTwo),
      civSlot: places[state.order.indexOf(seat.playerId)]!,
      personHash: person?.hash ?? null,
      picked: person?.picked ?? false,
      app: person?.app ?? false,
    }
  })
}

export function changeCivLobby(
  seats: Recipe['seats'],
  hostId: string,
  actor: string,
  state: CivLobbyState,
  input: Record<string, unknown>,
): CivLobbyState {
  const host = actor === hostId
  const revision = state.revision + 1
  if (input.change === 'apply') {
    if (!host) throw new ArchiveError('Only the host can set up the Civ lobby.', 403)
    const lobby = typeof input.lobby === 'string' && /^[a-f0-9]{64}$/.test(input.lobby) ? input.lobby : null
    return { ...state, revision, version: state.version + 1, applied: true, lobby, appliedAt: Date.now() }
  }
  if (input.change === 'release') {
    if (!host) throw new ArchiveError('Only the host can set up the Civ lobby.', 403)
    if (!state.applied || (input.lobby ?? null) !== (state.lobby ?? null)) return state
    return { ...state, revision, applied: false, lobby: null, appliedAt: 0 }
  }
  const seat = (id: unknown) => seats.find(value => value.playerId === id)
  if (input.change === 'swap') {
    const a = seat(input.a)
    const b = seat(input.b)
    if (!a || !b || a === b) throw new ArchiveError('Choose two players to swap.')
    if (!host && ((actor !== a.playerId && actor !== b.playerId) || a.team == null || a.team !== b.team))
      throw new ArchiveError('You can only swap places with a teammate.', 403)
    if (input.version !== state.version) throw new ArchiveError('The places changed. Check them and try again.', 409)
    const order = state.order.map(id => (id === a.playerId ? b.playerId : id === b.playerId ? a.playerId : id))
    return { ...state, revision, version: state.version + 1, order }
  }
  if (input.change === 'person') {
    const { hash, playerId } = input
    if (typeof playerId !== 'string' || !seat(playerId)) throw new ArchiveError('Choose a player from this match.')
    if (hash === null) {
      if (!host || !state.people[playerId]?.picked) return state
      const { [playerId]: _removed, ...people } = state.people
      return { ...state, revision, people }
    }
    if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))
      throw new ArchiveError('Could not match this player in Civ.')
    const own = playerId === actor
    if (!own && !host) throw new ArchiveError('Only the host can match players in Civ.', 403)
    const current = state.people[playerId]
    // A player's own app knows who they are in Civ better than the host does.
    if (!own && current && !current.picked) return state
    const person = { hash, app: own && input.app === true, picked: !own }
    if (current?.hash === hash && current.app === person.app && current.picked === person.picked) return state
    const others = Object.entries(state.people).filter(([id]) => id !== playerId)
    if (others.some(([, value]) => value.hash === hash && !value.picked)) return state
    return {
      ...state,
      revision,
      people: { ...Object.fromEntries(others.filter(([, value]) => value.hash !== hash)), [playerId]: person },
    }
  }
  throw new ArchiveError('Choose a change for the Civ lobby.')
}

export async function lobbyContext(
  db: D1Database,
  record: SessionRecord | null,
  actor: string,
  accountId: unknown,
  store?: CivLobbyStore,
  change?: Record<string, unknown>,
) {
  if (!record?.matchId || record.phase !== 'active' || !record.roster.slots.includes(actor))
    throw new ArchiveError('Only players in an active match can set up the Civ lobby.', 403)
  const agreement = parseGameSettingsAgreement(record.config.gameSettings)
  const rows = (
    await db
      .prepare(`SELECT p.player_id, p.team, p.civ_id, a.provider_account_id AS steam, player.display_name, m.draft_data
    FROM match_participants p JOIN matches m ON m.id=p.match_id
    LEFT JOIN players player ON player.id=p.player_id
    LEFT JOIN account_players u ON u.player_id=p.player_id
    LEFT JOIN auth_accounts a ON a.user_id=u.account_id AND a.provider='steam'
    WHERE p.match_id=? AND m.status='active'`)
      .bind(record.matchId)
      .all<{
        player_id: string
        team: number | null
        civ_id: string | null
        display_name: string | null
        steam: string | null
        draft_data: string | null
      }>()
  ).results
  const players = await Promise.all(
    rows.map(async p => ({
      playerId: p.player_id,
      team: p.team,
      civId: p.civ_id,
      displayName: record.roster.participants.find(m => m.playerId === p.player_id)?.displayName ?? p.display_name,
      steamHash: p.steam ? await archiveHash(`${record.id}:${p.steam}`) : null,
    })),
  )
  const recipe =
    agreement.ok &&
    lobbyRecipe(
      record.mode,
      record.roster.slots,
      players,
      agreement.value,
      getMapVoteResultFromDraftData(rows[0]?.draft_data ?? null),
      record.config.leaderDataVersion,
    )
  if (!recipe) throw new ArchiveError('Could not load the draft for this Civ lobby.', 409)
  const setup = {
    ...recipe,
    accountId: typeof accountId === 'string' ? accountId : null,
    playerId: actor,
    sessionId: record.id,
    matchId: record.matchId,
    sessionVersion: record.version,
    host: record.hostId === actor,
  }
  const context = {
    ...setup,
    importId: `lobby-${await archiveHash(JSON.stringify(setup))}`,
    expiresAt: Date.now() + 120_000,
  }
  let state = civLobbyState(recipe.seats, record.matchId, record.hostId, await store?.read())
  if (!store) return { ...context, seats: withCivLobby(recipe.seats, state) }
  if (change) {
    const next = changeCivLobby(recipe.seats, record.hostId, actor, state, change)
    if (next !== state) await store.write(next)
    state = next
  }
  const { version, revision, applied, lobby } = state
  return {
    ...context,
    seats: withCivLobby(recipe.seats, state),
    civLobby: { version, revision, applied, lobby, hostId: record.hostId },
  }
}
