import type { MapScriptId, MapTypeId, ResolvedMapVoteResult } from './map-vote.ts'
import type { GameMode } from './types.ts'
import { getMapVotePositions, isMapScriptId, isMapTypeId } from './map-vote.ts'
import { canStartWithPlayerCount, maxPlayerCount, playerCountOptions } from './mode.ts'

export const GAME_SETTINGS_SCHEMA_VERSION = 1
export const RANKED_SETTINGS_POLICY_VERSION = 1

export type GameMapSize = 'duel' | 'tiny' | 'small' | 'standard' | 'large' | 'huge'
export type GamePlayType = 'normal' | 'ranked'
export type GameRuleset = 'standard' | 'red-death'

export interface GameSettingOption<Id extends string = string> {
  id: Id
  label: string
}

/** Stored in `ridges`, which stays free text so older agreements still parse. */
export const RIDGE_OPTIONS = [
  { id: 'standard', label: 'Standard' },
  { id: 'classic', label: 'Classic' },
  { id: 'large-opening', label: 'Large opening' },
  { id: 'impenetrable', label: 'Impenetrable' },
] as const satisfies readonly GameSettingOption[]

/** Stored in `turnTimer`, which stays free text so older agreements still parse. */
export const TURN_TIMER_OPTIONS = [
  { id: 'off', label: 'Off' },
  { id: 'casual', label: 'Casual' },
  { id: 'civlan-cwc-2025', label: 'CivLan / CWC 2025' },
  { id: 'moderate', label: 'Moderate' },
  { id: 'competitive', label: 'Competitive' },
  { id: 'insane', label: 'Insane' },
  { id: 'blitz', label: 'Blitz' },
  { id: '2vi2-hot', label: '2VI2 HOT' },
] as const satisfies readonly GameSettingOption[]

export const HUT_TYPE_OPTIONS = [
  { id: 'builders', label: 'Builders' },
  { id: 'civics', label: 'Civics' },
  { id: 'diplomatic-favor', label: 'Diplomatic Favor' },
  { id: 'envoys', label: 'Envoys' },
  { id: 'eurekas', label: 'Eurekas' },
  { id: 'experience', label: 'Experience' },
  { id: 'faith', label: 'Faith' },
  { id: 'gold', label: 'Gold' },
  { id: 'governor-titles', label: 'Governor Titles' },
  { id: 'healing', label: 'Healing' },
  { id: 'inspirations', label: 'Inspirations' },
  { id: 'population', label: 'Population' },
  { id: 'relics', label: 'Relics' },
  { id: 'scouts', label: 'Scouts' },
  { id: 'settlers', label: 'Settlers' },
  { id: 'strategic-resources', label: 'Strategic Resources' },
  { id: 'technologies', label: 'Technologies' },
  { id: 'traders', label: 'Traders' },
] as const satisfies readonly GameSettingOption[]

export const BCY_OPTIONS = [
  { id: 'max', label: 'Max' },
  { id: 'balanced', label: 'Balanced' },
] as const satisfies readonly GameSettingOption[]

export const SETTLER_CAPTURE_OPTIONS = [
  { id: 'capture', label: 'Capture' },
  { id: 'sent-home', label: 'Sent home' },
] as const satisfies readonly GameSettingOption[]

export const DISASTER_LEVELS = [0, 1, 2, 3, 4] as const

export type HutTypeId = (typeof HUT_TYPE_OPTIONS)[number]['id']
export type GameBcy = (typeof BCY_OPTIONS)[number]['id']
export type GameSettlerCapture = (typeof SETTLER_CAPTURE_OPTIONS)[number]['id']

export const DEFAULT_HUT_TYPES: readonly HutTypeId[] = [
  'builders',
  'eurekas',
  'faith',
  'gold',
  'inspirations',
  'population',
  'relics',
  'scouts',
  'traders',
]

/** The multipliers the Goody Huts mod offers. Stored values outside this list still parse. */
export const HUT_FREQUENCY_OPTIONS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 3, 4, 5, 10, 20] as const

/** The Goody Huts mod's default hut types: everything except Settlers and Civics. */
const MOD_HUT_TYPES: readonly HutTypeId[] = HUT_TYPE_OPTIONS.map(option => option.id).filter(
  id => id !== 'settlers' && id !== 'civics',
)

/** Online speed, ancient start and no barbarians never change; the lobby has no controls for them. */
export const FIXED_GAME_SETTINGS = { speed: 'online', startingEra: 'ancient', barbarians: false } as const

export interface GameSettingsPresetValues {
  hutFrequencyMultiplier: number
  hutTypes: HutTypeId[]
  ridges: (typeof RIDGE_OPTIONS)[number]['id']
  bcy: GameBcy
  turnTimer: (typeof TURN_TIMER_OPTIONS)[number]['id']
  disasterLevel: 0 | 1 | 2 | 3 | 4
  wraparound: 'map-default' | 'enabled' | 'disabled'
  settlerCapture: GameSettlerCapture
}

export interface GameSettingsPreset {
  id: string
  label: string
  values: GameSettingsPresetValues
}

const PRESET_FIELDS = [
  'hutFrequencyMultiplier',
  'hutTypes',
  'ridges',
  'bcy',
  'turnTimer',
  'disasterLevel',
  'wraparound',
  'settlerCapture',
] as const satisfies readonly (keyof GameSettingsPresetValues)[]

function mphPreset(
  id: string,
  label: string,
  values: Pick<GameSettingsPresetValues, 'ridges' | 'bcy' | 'turnTimer' | 'disasterLevel'>,
): GameSettingsPreset {
  return {
    id,
    label,
    values: {
      hutFrequencyMultiplier: 1,
      hutTypes: [...MOD_HUT_TYPES],
      wraparound: 'map-default',
      settlerCapture: 'capture',
      ...values,
    },
  }
}

/** The ridge, BCY, timer and disaster values come from the installed MPH mod's presets. */
export const GAME_SETTINGS_PRESETS: readonly GameSettingsPreset[] = [
  {
    id: 'ppl',
    label: 'PPL',
    values: {
      hutFrequencyMultiplier: 1.75,
      hutTypes: [...DEFAULT_HUT_TYPES],
      ridges: 'classic',
      bcy: 'max',
      turnTimer: 'competitive',
      disasterLevel: 0,
      wraparound: 'map-default',
      settlerCapture: 'sent-home',
    },
  },
  mphPreset('cwc', 'Civilization World Cup', {
    ridges: 'classic',
    bcy: 'balanced',
    turnTimer: 'competitive',
    disasterLevel: 0,
  }),
  mphPreset('cpl-ffa', 'CPL FFA', { ridges: 'classic', bcy: 'max', turnTimer: 'competitive', disasterLevel: 2 }),
  mphPreset('civfr-squadron', 'Squadron CivFR', {
    ridges: 'classic',
    bcy: 'balanced',
    turnTimer: 'competitive',
    disasterLevel: 0,
  }),
  mphPreset('cpl-premier', 'CPL Premier League', {
    ridges: 'classic',
    bcy: 'balanced',
    turnTimer: 'competitive',
    disasterLevel: 0,
  }),
  mphPreset('royal-rumble', '1v1 Royal Rumble', {
    ridges: 'classic',
    bcy: 'balanced',
    turnTimer: '2vi2-hot',
    disasterLevel: 1,
  }),
  mphPreset('civfr-ffa', 'FFA CivFR', {
    ridges: 'standard',
    bcy: 'balanced',
    turnTimer: 'competitive',
    disasterLevel: 2,
  }),
  mphPreset('clc', 'Chinese League Cup', {
    ridges: 'standard',
    bcy: 'max',
    turnTimer: 'competitive',
    disasterLevel: 2,
  }),
  mphPreset('cpl-goat', 'CPL G.O.A.T', { ridges: 'standard', bcy: 'max', turnTimer: 'competitive', disasterLevel: 2 }),
]

export const DEFAULT_GAME_SETTINGS_PRESET_ID = 'ppl'

export function getGameSettingsPreset(id: string | null | undefined): GameSettingsPreset | null {
  return GAME_SETTINGS_PRESETS.find(preset => preset.id === id) ?? null
}

/** Normalized intent, not raw Civ/mod parameter values. Missing values remain unknown. */
export interface GameSettingsValues {
  hutFrequencyMultiplier?: number | null
  hutTypes?: HutTypeId[] | null
  bcy?: GameBcy | null
  disasterLevel?: 0 | 1 | 2 | 3 | 4 | null
  settlerCapture?: GameSettlerCapture | null
  cityStateCount?: number | null
  mapType?: MapTypeId | null
  mapScript?: MapScriptId | null
  mapSize?: GameMapSize | null
  speed?: 'online' | 'quick' | 'standard' | 'epic' | 'marathon' | null
  startingEra?:
    | 'ancient'
    | 'classical'
    | 'medieval'
    | 'renaissance'
    | 'industrial'
    | 'modern'
    | 'atomic'
    | 'information'
    | null
  barbarians?: boolean | null
  scoreVictory?: boolean | null
  scienceVictory?: boolean | null
  dominationVictory?: boolean | null
  cultureVictory?: boolean | null
  diplomaticVictory?: boolean | null
  religiousVictory?: boolean | null
  seaLevel?: string | null
  teamSpawns?: string | null
  wraparound?: 'map-default' | 'enabled' | 'disabled' | null
  resolvedWraparound?: boolean | null
  ridges?: string | null
  turnTimer?: string | null
  cityStates?: string[] | null
  bannedWonders?: string[] | null
  bannedPantheons?: string[] | null
  autoBannedLeaders?: string[] | null
}

export interface GameSettingsAgreement {
  schemaVersion: 1
  policyVersion: 1
  revision: number
  playType: GamePlayType
  ruleset: GameRuleset
  values: GameSettingsValues
  preset?: { id: string; revision: number }
}

export interface GameSettingsObservation {
  schemaVersion: 1
  agreementRevision: number
  observedAt: number
  source: { id: string; version: string }
  values: GameSettingsValues
}

export interface GameSettingsRosterSeat {
  playerId?: string | null
  role?: 'player' | 'observer' | 'city-state'
}

export interface RankedSettingsIssue {
  field: keyof GameSettingsValues | 'agreement' | 'roster' | 'ruleset'
  code: string
  message: string
}

export interface RankedSettingsValidation {
  policyVersion: 1
  status: 'valid' | 'invalid' | 'unknown' | 'normal'
  playerCount: number
  reasons: RankedSettingsIssue[]
  unknown: RankedSettingsIssue[]
}

export interface RankedSettingsInput {
  agreement?: unknown
  mode: GameMode
  roster: readonly GameSettingsRosterSeat[]
  targetSize?: number
  redDeath?: boolean
  permanentAlly?: boolean
  mapVoteResult?: Pick<ResolvedMapVoteResult, 'mapType' | 'mapScript'> | null
}

const MAP_SIZES = new Set<GameMapSize>(['duel', 'tiny', 'small', 'standard', 'large', 'huge'])
const BOOLEAN_FIELDS = [
  'barbarians',
  'scoreVictory',
  'scienceVictory',
  'dominationVictory',
  'cultureVictory',
  'diplomaticVictory',
  'religiousVictory',
  'resolvedWraparound',
] as const
const TEXT_FIELDS = ['seaLevel', 'teamSpawns', 'ridges', 'turnTimer'] as const
const LIST_FIELDS = ['cityStates', 'bannedWonders', 'bannedPantheons', 'autoBannedLeaders'] as const
const HUT_TYPE_IDS = new Set<string>(HUT_TYPE_OPTIONS.map(option => option.id))
const VALUE_FIELDS = new Set<string>([
  'hutFrequencyMultiplier',
  'hutTypes',
  'bcy',
  'disasterLevel',
  'settlerCapture',
  'cityStateCount',
  'mapType',
  'mapScript',
  'mapSize',
  'speed',
  'startingEra',
  'wraparound',
  ...BOOLEAN_FIELDS,
  ...TEXT_FIELDS,
  ...LIST_FIELDS,
])

function object(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 200
}

function positiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validValues(value: unknown): value is GameSettingsValues {
  if (!object(value) || Object.keys(value).some(key => !VALUE_FIELDS.has(key))) return false
  for (const field of BOOLEAN_FIELDS) if (value[field] != null && typeof value[field] !== 'boolean') return false
  for (const field of TEXT_FIELDS) if (value[field] != null && !text(value[field])) return false
  for (const field of LIST_FIELDS) {
    const list = value[field]
    if (list != null && (!Array.isArray(list) || list.length > 500 || !list.every(text))) return false
  }
  if (
    value.hutFrequencyMultiplier != null &&
    (typeof value.hutFrequencyMultiplier !== 'number' || !Number.isFinite(value.hutFrequencyMultiplier))
  )
    return false
  if (
    value.cityStateCount != null &&
    (typeof value.cityStateCount !== 'number' ||
      !Number.isSafeInteger(value.cityStateCount) ||
      value.cityStateCount < 0)
  )
    return false
  if (value.mapType != null && (typeof value.mapType !== 'string' || !isMapTypeId(value.mapType))) return false
  if (value.mapScript != null && (typeof value.mapScript !== 'string' || !isMapScriptId(value.mapScript))) return false
  if (value.mapSize != null && !MAP_SIZES.has(value.mapSize as GameMapSize)) return false
  if (value.speed != null && !['online', 'quick', 'standard', 'epic', 'marathon'].includes(value.speed as string))
    return false
  if (
    value.startingEra != null &&
    !['ancient', 'classical', 'medieval', 'renaissance', 'industrial', 'modern', 'atomic', 'information'].includes(
      value.startingEra as string,
    )
  )
    return false
  if (value.wraparound != null && !['map-default', 'enabled', 'disabled'].includes(value.wraparound as string))
    return false
  if (value.hutTypes != null) {
    const types = value.hutTypes
    if (
      !Array.isArray(types) ||
      !types.every(type => HUT_TYPE_IDS.has(type as string)) ||
      new Set(types).size !== types.length
    )
      return false
  }
  if (value.bcy != null && !BCY_OPTIONS.some(option => option.id === value.bcy)) return false
  if (value.settlerCapture != null && !SETTLER_CAPTURE_OPTIONS.some(option => option.id === value.settlerCapture))
    return false
  if (
    value.disasterLevel != null &&
    (typeof value.disasterLevel !== 'number' || !(DISASTER_LEVELS as readonly number[]).includes(value.disasterLevel))
  )
    return false
  return true
}

/** Hut types in option order, so the same choice always compares and stores the same way. */
function orderedHutTypes(types: readonly string[]) {
  return HUT_TYPE_OPTIONS.map(option => option.id).filter(id => types.includes(id))
}

export function parseGameSettingsAgreement(
  value: unknown,
): { ok: true; value: GameSettingsAgreement } | { ok: false; error: string } {
  if (
    !object(value) ||
    value.schemaVersion !== 1 ||
    value.policyVersion !== 1 ||
    !positiveInteger(value.revision) ||
    (value.playType !== 'normal' && value.playType !== 'ranked') ||
    (value.ruleset !== 'standard' && value.ruleset !== 'red-death') ||
    !validValues(value.values) ||
    (value.preset != null &&
      (!object(value.preset) || !text(value.preset.id) || !positiveInteger(value.preset.revision)))
  )
    return { ok: false, error: 'Check the game settings before starting.' }

  // Copy only the declarative contract; never carry arbitrary client keys into a recipe.
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      policyVersion: 1,
      revision: value.revision,
      playType: value.playType,
      ruleset: value.ruleset,
      values: Object.fromEntries(
        Object.entries(value.values)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [
            key,
            key === 'hutTypes' && Array.isArray(entry)
              ? orderedHutTypes(entry)
              : Array.isArray(entry)
                ? [...entry]
                : entry,
          ]),
      ),
      ...(object(value.preset)
        ? { preset: { id: value.preset.id as string, revision: value.preset.revision as number } }
        : {}),
    },
  }
}

/** True when two agreements hold the same settings, whatever order their values were saved in. */
export function sameGameSettingsAgreement(left: unknown, right: unknown): boolean {
  const a = parseGameSettingsAgreement(left)
  const b = parseGameSettingsAgreement(right)
  if (!a.ok || !b.ok) return JSON.stringify(left) === JSON.stringify(right)
  return JSON.stringify(a.value) === JSON.stringify(b.value)
}

function sortedValues(values: GameSettingsValues): GameSettingsValues {
  return Object.fromEntries(
    Object.entries(values).sort(([left], [right]) => left.localeCompare(right)),
  ) as GameSettingsValues
}

function presetValues(preset: GameSettingsPreset): GameSettingsValues {
  return { ...preset.values, hutTypes: [...preset.values.hutTypes] }
}

/** What a new lobby starts with: the fixed values plus a preset's values (PPL unless another is given). */
export function createDefaultGameSettingsValues(presetId?: string | null): GameSettingsValues {
  const preset = getGameSettingsPreset(presetId) ?? getGameSettingsPreset(DEFAULT_GAME_SETTINGS_PRESET_ID)!
  return { ...FIXED_GAME_SETTINGS, ...presetValues(preset) }
}

/** The preset an agreement uses. Agreements saved before presets existed, or with an unknown preset, count as PPL. */
export function getAgreementPreset(agreement: Pick<GameSettingsAgreement, 'preset'>): GameSettingsPreset {
  return getGameSettingsPreset(agreement.preset?.id) ?? getGameSettingsPreset(DEFAULT_GAME_SETTINGS_PRESET_ID)!
}

/** Sets every preset value and records the preset. Other values, such as the map, stay. */
export function applyGameSettingsPreset(agreement: GameSettingsAgreement, presetId: string): GameSettingsAgreement {
  const preset = getGameSettingsPreset(presetId)
  if (!preset || agreement.ruleset === 'red-death') return agreement
  return {
    ...agreement,
    values: { ...FIXED_GAME_SETTINGS, ...agreement.values, ...presetValues(preset) },
    preset: { id: preset.id, revision: 1 },
  }
}

/** The preset values that differ from the agreement's, so the lobby can show the preset as changed. */
export function getChangedPresetFields(agreement: GameSettingsAgreement): (typeof PRESET_FIELDS)[number][] {
  const preset = getAgreementPreset(agreement)
  const normalized = (field: (typeof PRESET_FIELDS)[number], values: GameSettingsValues) => {
    if (field === 'hutTypes') return values.hutTypes ? orderedHutTypes(values.hutTypes) : null
    if (field === 'wraparound') return values.wraparound ?? 'map-default'
    return values[field] ?? null
  }
  return PRESET_FIELDS.filter(
    field =>
      JSON.stringify(normalized(field, agreement.values)) !== JSON.stringify(normalized(field, presetValues(preset))),
  )
}

/** A new lobby's agreement. It starts from a preset (PPL unless another is given); Red Death has no presets or values. */
export function createDefaultGameSettingsAgreement(
  options: { redDeath?: boolean; playType?: GamePlayType; presetId?: string | null } = {},
): GameSettingsAgreement {
  const preset = getGameSettingsPreset(options.presetId) ?? getGameSettingsPreset(DEFAULT_GAME_SETTINGS_PRESET_ID)!
  return {
    schemaVersion: 1,
    policyVersion: 1,
    revision: 1,
    playType: options.playType ?? 'normal',
    ruleset: options.redDeath ? 'red-death' : 'standard',
    values: options.redDeath ? {} : createDefaultGameSettingsValues(preset.id),
    ...(options.redDeath ? {} : { preset: { id: preset.id, revision: 1 } }),
  }
}

export const ALLIANCE_OPTIONS = [
  { id: 'military', label: 'Military' },
  { id: 'cultural', label: 'Cultural' },
  { id: 'religious', label: 'Religious' },
  { id: 'economic', label: 'Economic' },
  { id: 'research', label: 'Research' },
] as const satisfies readonly GameSettingOption[]
export type AllianceId = (typeof ALLIANCE_OPTIONS)[number]['id']

/** The rules of the default preset that MPH's own version gets wrong or leaves open. */
export function getPresetRules(
  presetId: string | null | undefined,
  mode: GameMode,
): {
  mapScript: MapScriptId
  seaLevel?: 'low'
  alliances: Record<AllianceId, boolean>
  mphAlliances: AllianceId[]
} | null {
  if (presetId !== DEFAULT_GAME_SETTINGS_PRESET_ID) return null
  return {
    mapScript: 'pangaea-ultima',
    seaLevel: mode === 'ffa' ? undefined : 'low',
    alliances: {
      military: mode === '4v4' || mode === '6v6',
      cultural: true,
      religious: true,
      economic: true,
      research: true,
    },
    mphAlliances: mode === '1v1' ? ['cultural'] : ['cultural', 'religious', 'economic', 'research'],
  }
}

export function getRankedMapSize(playerCount: number): GameMapSize | null {
  if (playerCount === 2) return 'duel'
  if (playerCount === 4) return 'tiny'
  if (playerCount === 6) return 'small'
  if (playerCount === 7 || playerCount === 8) return 'standard'
  if (playerCount === 9 || playerCount === 10) return 'large'
  if (playerCount === 11 || playerCount === 12) return 'huge'
  return null
}

export function getRankedCityStateCount(playerCount: number): number {
  return Math.ceil(1.5 * playerCount)
}

/** What a new multiplayer lobby has in Civ, from the setup files of Civ, BBG, BBM, MPH and Goody Huts. BCY starts off. */
const CIV_DEFAULT_SETTINGS: GameSettingsValues = {
  speed: 'online',
  startingEra: 'ancient',
  barbarians: true,
  mapSize: 'small',
  disasterLevel: 2,
  turnTimer: 'civlan-cwc-2025',
  ridges: 'standard',
  seaLevel: 'standard',
  teamSpawns: 'standard',
  settlerCapture: 'capture',
  hutFrequencyMultiplier: 1,
  hutTypes: [...MOD_HUT_TYPES],
  scoreVictory: true,
  scienceVictory: true,
  dominationVictory: true,
  cultureVictory: true,
  diplomaticVictory: true,
  religiousVictory: true,
}
/** Changing the map size also resets the city-state count. */
const MAP_SIZE_CITY_STATES: Record<GameMapSize, number> = {
  duel: 3,
  tiny: 6,
  small: 9,
  standard: 12,
  large: 15,
  huge: 18,
}
const WRAPPING_MAPS = new Set<MapScriptId>(['pangaea-ultima', 'mesopotamia', 'seven-seas'])

/** What each MPH preset sets in Civ, from the mod's Config.xml files. Missing settings stay as they were. */
const presetShared = { startingEra: 'ancient', barbarians: false, turnTimer: 'competitive' } as const
const presetTeams = { ...presetShared, mapSize: 'standard', ridges: 'classic', disasterLevel: 0 } as const
const presetEastWest = {
  ...presetShared,
  mapSize: 'duel',
  ridges: 'standard',
  disasterLevel: 0,
  bcy: 'max',
  teamSpawns: 'east-vs-west',
  settlerCapture: 'sent-home',
  religiousVictory: false,
} as const
const PRESET_CIV_SETTINGS: Record<string, GameSettingsValues> = {
  'cwc': { ...presetTeams, bcy: 'balanced' },
  'cpl-ffa': { ...presetShared, mapSize: 'large', ridges: 'classic', bcy: 'max' },
  'civfr-squadron': { ...presetTeams, bcy: 'balanced' },
  'cpl-premier': { ...presetTeams, bcy: 'balanced' },
  'royal-rumble': {
    ...presetShared,
    mapSize: 'duel',
    ridges: 'classic',
    disasterLevel: 1,
    bcy: 'balanced',
    turnTimer: '2vi2-hot',
    religiousVictory: false,
  },
  'civfr-ffa': { startingEra: 'ancient', turnTimer: 'competitive', mapSize: 'standard', bcy: 'balanced' },
  'clc': {
    ...presetShared,
    mapSize: 'standard',
    ridges: 'standard',
    disasterLevel: 2,
    bcy: 'max',
    seaLevel: 'low',
    religiousVictory: true,
  },
  [DEFAULT_GAME_SETTINGS_PRESET_ID]: { ...presetEastWest, seaLevel: 'standard', cityStateCount: 12 },
  'cpl-goat': {
    ...presetShared,
    mapSize: 'large',
    disasterLevel: 2,
    bcy: 'max',
    seaLevel: 'low',
    diplomaticVictory: false,
  },
}

/** Lists in a different order are the same setting. */
const comparable = (value: unknown) => (Array.isArray(value) ? value.toSorted().join() : value)

/** The agreed settings a host still has to change in a new Civ lobby after choosing the MPH preset. */
export function getSettingsAfterPreset(
  agreement: GameSettingsAgreement,
  options: {
    mode: GameMode
    playerCount: number
    mapVoteResult?: Pick<ResolvedMapVoteResult, 'mapType' | 'mapScript'> | null
  },
): GameSettingsValues {
  const { mapType, resolvedWraparound, autoBannedLeaders: _banned, ...values } = agreement.values
  const id = getGameSettingsPreset(agreement.preset?.id)?.id
  const covered: GameSettingsValues = { ...CIV_DEFAULT_SETTINGS, ...(id ? PRESET_CIV_SETTINGS[id] : {}) }
  // The default preset has a duel version.
  if (id === DEFAULT_GAME_SETTINGS_PRESET_ID && options.mode === '1v1') {
    covered.seaLevel = 'low'
    covered.cityStateCount = 3
  }
  if (id) values.mapSize ??= getRankedMapSize(options.playerCount)
  const vote = options.mapVoteResult
  if (vote) values.mapScript = vote.mapScript
  const rules = getPresetRules(id, options.mode)
  values.mapScript ??= rules?.mapScript
  values.seaLevel ??= rules?.seaLevel
  values.teamSpawns = vote?.mapType ?? values.teamSpawns ?? mapType
  if (values.mapScript === 'pangaea-ultima-no-wrap') values.wraparound = 'disabled'
  else if (values.wraparound == null && resolvedWraparound != null)
    values.wraparound = resolvedWraparound ? 'enabled' : 'disabled'
  if (values.wraparound === 'map-default') delete values.wraparound
  if (values.mapScript && WRAPPING_MAPS.has(values.mapScript)) covered.wraparound = 'enabled'
  const size = values.mapSize ?? covered.mapSize!
  if (size !== covered.mapSize) covered.cityStateCount = MAP_SIZE_CITY_STATES[size]
  covered.cityStateCount ??= MAP_SIZE_CITY_STATES[size]
  if (values.hutFrequencyMultiplier === 0 || values.hutTypes?.length === 0) {
    values.hutFrequencyMultiplier = 0
    delete values.hutTypes
  }
  return Object.fromEntries(
    Object.entries(values).filter(
      ([field, value]) =>
        value != null &&
        !(Array.isArray(value) && value.length === 0) &&
        comparable(covered[field as keyof GameSettingsValues]) !== comparable(value),
    ),
  )
}
export const RANKED_MAX_HUT_FREQUENCY = 2

/** Sets the values Ranked requires for this many players. A map or unknown mod value is never guessed. */
export function fixRankedSettings(agreement: GameSettingsAgreement, playerCount: number): GameSettingsAgreement {
  if (agreement.ruleset === 'red-death') return agreement
  const size = getRankedMapSize(playerCount)
  const huts = agreement.values.hutFrequencyMultiplier
  return {
    ...agreement,
    values: {
      ...agreement.values,
      ...(size ? { mapSize: size } : {}),
      cityStateCount: getRankedCityStateCount(playerCount),
      ...FIXED_GAME_SETTINGS,
      scoreVictory: true,
      scienceVictory: true,
      dominationVictory: true,
      ...(huts == null ? {} : { hutFrequencyMultiplier: Math.max(0, Math.min(RANKED_MAX_HUT_FREQUENCY, huts)) }),
    },
  }
}

/** Sets Ranked's required values for the players who start the game, with a new revision when a value changes. */
export function applyRankedRequiredSettings<T extends GameSettingsAgreement | null | undefined>(
  agreement: T,
  playerCount: number,
): T {
  if (!agreement || agreement.playType !== 'ranked') return agreement
  const fixed = sortedValues(fixRankedSettings(agreement, playerCount).values)
  if (JSON.stringify(fixed) === JSON.stringify(sortedValues(agreement.values))) return agreement
  return { ...agreement, values: fixed, revision: agreement.revision + 1 } as T
}
export function validateRankedSettings(input: RankedSettingsInput): RankedSettingsValidation {
  const players = input.roster.filter(seat => (seat.role == null || seat.role === 'player') && !!seat.playerId)
  const playerCount = players.length
  const result: RankedSettingsValidation = { policyVersion: 1, status: 'valid', playerCount, reasons: [], unknown: [] }
  const invalid = (field: RankedSettingsIssue['field'], code: string, message: string) =>
    result.reasons.push({ field, code, message })
  const unknown = (field: RankedSettingsIssue['field'], message: string) =>
    result.unknown.push({ field, code: 'unknown', message })
  if (new Set(players.map(seat => seat.playerId)).size !== playerCount)
    invalid('roster', 'duplicate-player', 'A player appears in more than one seat.')
  const targetSize =
    input.targetSize ??
    (playerCountOptions(input.mode).includes(playerCount) ? playerCount : maxPlayerCount(input.mode))
  if (!canStartWithPlayerCount(input.mode, playerCount, targetSize, input))
    invalid('roster', 'player-count', 'This mode cannot start with the current player count.')
  if (input.agreement == null) {
    unknown('agreement', 'Game settings have not been recorded.')
  } else {
    const parsed = parseGameSettingsAgreement(input.agreement)
    if (!parsed.ok) {
      invalid('agreement', 'malformed', parsed.error)
    } else {
      const agreement = parsed.value
      if (agreement.ruleset !== (input.redDeath ? 'red-death' : 'standard'))
        invalid('ruleset', 'ruleset-mismatch', 'Choose settings for this game mode.')
      if (agreement.playType === 'normal') {
        result.status = result.reasons.length ? 'invalid' : 'normal'
        return result
      }
      if (!input.redDeath) {
        const values = { ...agreement.values }
        if (input.mapVoteResult) {
          values.mapType = input.mapVoteResult.mapType
          values.mapScript = input.mapVoteResult.mapScript
        }
        const check = (field: keyof GameSettingsValues, valid: boolean, code: string, message: string) => {
          if (values[field] == null) unknown(field, `${message} This setting has not been recorded.`)
          else if (!valid) invalid(field, code, message)
        }
        check(
          'hutFrequencyMultiplier',
          values.hutFrequencyMultiplier! >= 0 && values.hutFrequencyMultiplier! <= 2,
          'hut-frequency',
          'Set hut frequency between 0× and 2×.',
        )
        check(
          'cityStateCount',
          values.cityStateCount === getRankedCityStateCount(playerCount),
          'city-state-count',
          `Set ${getRankedCityStateCount(playerCount)} city-states for ${playerCount} players.`,
        )
        const requiredSize = getRankedMapSize(playerCount)
        if (requiredSize == null) {
          invalid('mapSize', 'unsupported-size', 'There is no Ranked map size for this player count.')
        } else {
          check(
            'mapSize',
            values.mapSize === requiredSize,
            'map-size',
            `Use ${requiredSize[0]!.toUpperCase()}${requiredSize.slice(1)} map size for ${playerCount} players.`,
          )
        }
        if (
          input.mapVoteResult &&
          (values.mapType == null ||
            values.mapScript == null ||
            values.mapType === 'random' ||
            values.mapScript === 'random')
        ) {
          invalid('mapScript', 'unresolved-map', 'Finish map voting before starting.')
        } else if (
          values.mapType == null ||
          values.mapScript == null ||
          values.mapType === 'random' ||
          values.mapScript === 'random'
        )
          unknown('mapScript', 'Choose a map or finish map voting.')
        else if (!getMapVotePositions(values.mapScript, input.mode).some(option => option.id === values.mapType))
          invalid('mapScript', 'map-pool', 'Choose a supported map and team spawn combination from map voting.')
        check('scoreVictory', values.scoreVictory === true, 'score-victory', 'Enable Score victory.')
        check('scienceVictory', values.scienceVictory === true, 'science-victory', 'Enable Science victory.')
        check(
          'dominationVictory',
          values.dominationVictory === true,
          'domination-victory',
          'Enable Domination victory.',
        )
        check('barbarians', values.barbarians === false, 'barbarians', 'Turn barbarians off.')
        check('startingEra', values.startingEra === 'ancient', 'starting-era', 'Choose an Ancient starting era.')
        check('speed', values.speed === 'online', 'speed', 'Choose Online game speed.')
      }
    }
  }
  result.status = result.reasons.length ? 'invalid' : result.unknown.length ? 'unknown' : 'valid'
  return result
}

export function getRankedSettingsStartError(result: RankedSettingsValidation): string | null {
  return result.status === 'invalid'
    ? `${result.reasons.map(reason => reason.message).join(' ')} To play anyway, switch to Normal.`
    : null
}

/** Read-back is evidence about one agreed revision, never a mutation of accepted settings. */
export function compareGameSettingsObservation(
  agreement: GameSettingsAgreement,
  observation: unknown,
): {
  status: 'matching' | 'conflicting' | 'unknown' | 'stale'
  fields: (keyof GameSettingsValues)[]
} {
  if (
    !object(observation) ||
    observation.schemaVersion !== 1 ||
    !positiveInteger(observation.agreementRevision) ||
    typeof observation.observedAt !== 'number' ||
    !Number.isFinite(observation.observedAt) ||
    observation.observedAt <= 0 ||
    !object(observation.source) ||
    !text(observation.source.id) ||
    !text(observation.source.version) ||
    !validValues(observation.values)
  )
    return { status: 'unknown', fields: [] }
  if (observation.agreementRevision !== agreement.revision) return { status: 'stale', fields: [] }
  const observedValues = observation.values
  const fields = (Object.keys(agreement.values) as (keyof GameSettingsValues)[]).filter(
    field => agreement.values[field] != null,
  )
  const comparable = (values: GameSettingsValues, field: keyof GameSettingsValues) =>
    field === 'hutTypes' && values.hutTypes ? orderedHutTypes(values.hutTypes) : values[field]
  const conflicts = fields.filter(
    field =>
      observedValues[field] != null &&
      JSON.stringify(comparable(agreement.values, field)) !== JSON.stringify(comparable(observedValues, field)),
  )
  if (conflicts.length) return { status: 'conflicting', fields: conflicts }
  return {
    status: fields.length > 0 && fields.every(field => observedValues[field] != null) ? 'matching' : 'unknown',
    fields: [],
  }
}

export interface GameSettingsRecipe {
  schemaVersion: 1
  sessionId: string
  sessionRevision: number
  agreement: GameSettingsAgreement
  roster: { playerId: string }[]
  validation: RankedSettingsValidation
}

/** A normalized handoff. Native parameter mapping and application require a supported bridge. */
export function buildGameSettingsRecipe(
  input: RankedSettingsInput & { sessionId: string; sessionRevision: number },
): GameSettingsRecipe {
  const parsed = parseGameSettingsAgreement(input.agreement)
  if (!parsed.ok) throw new Error(parsed.error)
  if (!text(input.sessionId) || !positiveInteger(input.sessionRevision))
    throw new Error('Check the match before exporting its settings.')
  const agreement = parsed.value
  if (input.mapVoteResult) {
    agreement.values.mapType = input.mapVoteResult.mapType
    agreement.values.mapScript = input.mapVoteResult.mapScript
  }
  const validation = validateRankedSettings({ ...input, agreement })
  const error = getRankedSettingsStartError(validation)
  if (error) throw new Error(error)
  return {
    schemaVersion: 1,
    sessionId: input.sessionId,
    sessionRevision: input.sessionRevision,
    agreement,
    roster: input.roster
      .filter(seat => (seat.role == null || seat.role === 'player') && !!seat.playerId)
      .map(seat => ({ playerId: seat.playerId! })),
    validation,
  }
}
