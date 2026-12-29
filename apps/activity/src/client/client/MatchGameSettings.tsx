import type { MessageKey } from './i18n'
import type { GameSettingOption, GameSettingsValues } from '@civup/game'
import {
  BCY_OPTIONS,
  HUT_TYPE_OPTIONS,
  MAP_SCRIPT_BY_ID,
  MAP_TYPE_BY_ID,
  RIDGE_OPTIONS,
  SETTLER_CAPTURE_OPTIONS,
  TURN_TIMER_OPTIONS,
} from '@civup/game'
import { t } from './i18n'
import { locale } from './preferences'

export const labels: Record<keyof GameSettingsValues, MessageKey> = {
  mapType: 'map',
  mapScript: 'map',
  mapSize: 'map_size',
  speed: 'speed',
  startingEra: 'starting_era',
  cityStateCount: 'city_states',
  hutFrequencyMultiplier: 'huts',
  hutTypes: 'hut_types',
  bcy: 'bcy',
  disasterLevel: 'disasters',
  settlerCapture: 'settler_capture',
  seaLevel: 'sea_level',
  teamSpawns: 'team_spawns',
  wraparound: 'wraparound',
  resolvedWraparound: 'wraparound',
  ridges: 'ridges',
  turnTimer: 'mph_timer',
  barbarians: 'barbarians',
  scoreVictory: 'score_victory',
  scienceVictory: 'science_victory',
  dominationVictory: 'domination_victory',
  cultureVictory: 'culture_victory',
  diplomaticVictory: 'diplomatic_victory',
  religiousVictory: 'religious_victory',
  cityStates: 'selected_city_states',
  bannedWonders: 'banned_wonders',
  bannedPantheons: 'banned_pantheons',
  autoBannedLeaders: 'auto_banned_leaders',
}
const values: Record<string, MessageKey> = {
  'online': 'bridge_online',
  'quick': 'bridge_quick',
  'standard': 'bridge_standard',
  'epic': 'bridge_epic',
  'marathon': 'bridge_marathon',
  'ancient': 'bridge_ancient',
  'classical': 'bridge_classical',
  'medieval': 'bridge_medieval',
  'renaissance': 'bridge_renaissance',
  'industrial': 'bridge_industrial',
  'modern': 'bridge_modern',
  'atomic': 'bridge_atomic',
  'information': 'bridge_information',
  'enabled': 'enabled',
  'disabled': 'disabled',
  'map-default': 'map_default',
}
function name(value: string) {
  return values[value] ? t(values[value]) : value.replace(/[-_]/g, ' ').replace(/\b\w/g, letter => letter.toUpperCase())
}

const optionLists: Partial<Record<keyof GameSettingsValues, readonly GameSettingOption[]>> = {
  ridges: RIDGE_OPTIONS,
  turnTimer: TURN_TIMER_OPTIONS,
  bcy: BCY_OPTIONS,
  settlerCapture: SETTLER_CAPTURE_OPTIONS,
}
function hutTypeNames(types: string[]) {
  return types.map(type => HUT_TYPE_OPTIONS.find(option => option.id === type)?.label ?? name(type)).join(', ')
}

export function settingText(
  field: keyof GameSettingsValues,
  value: NonNullable<GameSettingsValues[keyof GameSettingsValues]>,
) {
  let text: string
  if (field === 'mapType')
    text = MAP_TYPE_BY_ID[value as NonNullable<GameSettingsValues['mapType']>]?.name ?? name(String(value))
  else if (field === 'mapScript')
    text = MAP_SCRIPT_BY_ID[value as NonNullable<GameSettingsValues['mapScript']>]?.name ?? name(String(value))
  else if (field === 'hutTypes') text = hutTypeNames(value as string[])
  else if (field === 'wraparound' && (value === 'enabled' || value === 'disabled'))
    text = t(value === 'enabled' ? 'wrap' : 'no_wrap')
  else if (typeof value === 'string' && optionLists[field])
    text = optionLists[field].find(option => option.id === value)?.label ?? name(value)
  else if (typeof value === 'boolean') text = t(value ? 'enabled' : 'disabled')
  else if (typeof value === 'number') text = new Intl.NumberFormat(locale()).format(value)
  else if (Array.isArray(value)) text = value.map(name).join(', ')
  else text = name(value)
  return text
}
