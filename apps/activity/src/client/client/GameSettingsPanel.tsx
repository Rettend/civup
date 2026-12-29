import type { MessageKey } from './i18n'
import type {
  GameMode,
  GameSettingOption,
  GameSettingsAgreement,
  GameSettingsObservation,
  GameSettingsValues,
  HutTypeId,
} from '@civup/game'
import { createEffect, createMemo, createSignal, For, Show } from 'solid-js'
import {
  applyGameSettingsPreset,
  BCY_OPTIONS,
  compareGameSettingsObservation,
  FIXED_GAME_SETTINGS,
  fixRankedSettings,
  GAME_SETTINGS_PRESETS,
  getAgreementPreset,
  getChangedPresetFields,
  getRankedMapSize,
  HUT_FREQUENCY_OPTIONS,
  HUT_TYPE_OPTIONS,
  MAP_VOTE_MAPS,
  getMapVotePositions,
  RANKED_MAX_HUT_FREQUENCY,
  RIDGE_OPTIONS,
  sameGameSettingsAgreement,
  SETTLER_CAPTURE_OPTIONS,
  TURN_TIMER_OPTIONS,
  validateRankedSettings,
} from '@civup/game'
import { Badge } from '~/client/components/ui/Badge'
import { Button } from '~/client/components/ui/Button'
import { Dropdown } from '~/client/components/ui/Dropdown'
import { Menu } from '~/client/components/ui/Menu'
import { Slider } from '~/client/components/ui/Slider'
import { Switch } from '~/client/components/ui/Switch'
import { TextInput } from '~/client/components/ui/TextInput'
import { Tooltip } from '~/client/components/ui/Tooltip'
import { activityApiPost } from '../lib/activity-request'
import { t } from './i18n'
import { chooseLobbyPreset } from './preferences'
import './game-settings-panel.css'

const settingLabels: Record<keyof GameSettingsValues, MessageKey> = {
  hutFrequencyMultiplier: 'huts',
  hutTypes: 'hut_types',
  bcy: 'bcy',
  disasterLevel: 'disasters',
  settlerCapture: 'settler_capture',
  cityStateCount: 'city_states',
  mapType: 'map',
  mapScript: 'map',
  mapSize: 'map_size',
  speed: 'speed',
  startingEra: 'starting_era',
  barbarians: 'barbarians',
  scoreVictory: 'score_victory',
  scienceVictory: 'science_victory',
  dominationVictory: 'domination_victory',
  cultureVictory: 'culture_victory',
  diplomaticVictory: 'diplomatic_victory',
  religiousVictory: 'religious_victory',
  seaLevel: 'sea_level',
  teamSpawns: 'team_spawns',
  wraparound: 'wraparound',
  resolvedWraparound: 'wraparound',
  ridges: 'ridges',
  turnTimer: 'mph_timer',
  cityStates: 'selected_city_states',
  bannedWonders: 'banned_wonders',
  bannedPantheons: 'banned_pantheons',
  autoBannedLeaders: 'auto_banned_leaders',
}

function settingValue(value: GameSettingsValues[keyof GameSettingsValues]) {
  if (value == null) return '—'
  if (typeof value === 'boolean') return t(value ? 'enabled' : 'disabled')
  if (Array.isArray(value)) return value.length ? value.join(', ') : '—'
  return String(value)
}

const optionLists: Partial<Record<keyof GameSettingsValues, readonly GameSettingOption[]>> = {
  ridges: RIDGE_OPTIONS,
  turnTimer: TURN_TIMER_OPTIONS,
  bcy: BCY_OPTIONS,
  settlerCapture: SETTLER_CAPTURE_OPTIONS,
}

/** Speed, start era and barbarians are never chosen in a lobby, so they only show when an older agreement differs. */
function isFixedSetting(field: keyof GameSettingsValues, values: GameSettingsValues) {
  return (
    field in FIXED_GAME_SETTINGS && values[field] === FIXED_GAME_SETTINGS[field as keyof typeof FIXED_GAME_SETTINGS]
  )
}

function hutTypeSummary(types: readonly string[] | null | undefined) {
  const count = types?.length ?? 0
  return count ? `${count} ${t(count === 1 ? 'hut_type_one' : 'hut_type_many')}` : t('hut_types_none')
}

/** The options for a choice, keeping a stored value that is not on the list so it is never hidden. */
function choices(options: readonly GameSettingOption[], current: string | null | undefined) {
  const list = options.map(option => ({ value: option.id, label: option.label }))
  if (current == null || current === '') return [{ value: '', label: t('lobby_choose_setting') }, ...list]
  return list.some(option => option.value === current) ? list : [...list, { value: current, label: current }]
}

/** The Goody Huts mod's multipliers, keeping a stored value that is not on the list so it is never hidden. */
function hutFrequencyChoices(current: number | null | undefined, ranked = false) {
  const list = HUT_FREQUENCY_OPTIONS.filter(value => !ranked || value <= RANKED_MAX_HUT_FREQUENCY).map(value => ({
    value: String(value),
    label: String(value),
  }))
  if (current == null) return [{ value: '', label: t('lobby_choose_setting') }, ...list]
  return list.some(option => option.value === String(current))
    ? list
    : [...list, { value: String(current), label: String(current) }]
}

/** Arrow keys move between the hut type switches, because Tab closes the popover. */
function moveFocus(event: KeyboardEvent) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
  event.preventDefault()
  const switches = [...(event.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="switch"]')]
  const index = switches.indexOf(document.activeElement as HTMLElement)
  const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + switches.length) % switches.length
  switches[next]?.focus()
}

export function knownGameSettings(values: GameSettingsValues) {
  return (Object.keys(settingLabels) as (keyof GameSettingsValues)[]).filter(
    field =>
      values[field] != null &&
      !isFixedSetting(field, values) &&
      !(field === 'mapScript' && values.mapType != null) &&
      !(field === 'resolvedWraparound' && values.wraparound != null),
  )
}

export function displaySetting(field: keyof GameSettingsValues, values: GameSettingsValues) {
  const value = values[field]
  if (field === 'hutTypes') return values.hutTypes == null ? '—' : hutTypeSummary(values.hutTypes)
  if (field === 'disasterLevel' && typeof value === 'number') return String(value)
  if (field === 'wraparound' && value === 'disabled') return t('no_wrap')
  if (field === 'wraparound' && value === 'enabled') return t('wrap')
  if (typeof value === 'string' && optionLists[field])
    return optionLists[field].find(option => option.id === value)?.label ?? value
  if (field === 'mapType' || field === 'mapScript') {
    return (
      MAP_VOTE_MAPS.find(map => map.mapType === values.mapType && map.mapScript === values.mapScript)?.name ??
      settingValue(value)
    )
  }
  if (field === 'mapSize' && typeof value === 'string') return t(`size_${value}` as MessageKey)
  if (field === 'speed' && typeof value === 'string') return t(`speed_${value}` as MessageKey)
  if (field === 'startingEra' && typeof value === 'string') return t(`era_${value}` as MessageKey)
  if (field === 'wraparound' && value === 'map-default') return t('map_default')
  return settingValue(value)
}

export function emptyGameSettings(redDeath = false): GameSettingsAgreement {
  return {
    schemaVersion: 1,
    policyVersion: 1,
    revision: 1,
    playType: 'normal',
    ruleset: redDeath ? 'red-death' : 'standard',
    values: {},
  }
}

const RANKED_VICTORIES: readonly (keyof GameSettingsValues)[] = ['scoreVictory', 'scienceVictory', 'dominationVictory']

/** Team games start full, so they use the lobby size. FFA uses the players present once they make a Ranked game. */
export function rankedPlayerCount(mode: GameMode, players: number, targetSize: number): number {
  if (mode !== 'ffa') return targetSize
  return getRankedMapSize(players) ? players : targetSize
}

export function GameSettingsPanel(props: {
  agreement?: GameSettingsAgreement
  observation?: GameSettingsObservation
  mode: GameMode
  playerIds: string[]
  targetSize: number
  redDeath: boolean
  permanentAlly?: boolean
  host: boolean
  lobbyId: string
  userId: string | null
  /** False between seasons: Ranked is turned off and the reason is shown. Defaults to true. */
  rankedAvailable?: boolean
  onSaved: () => void
}) {
  const [agreement, setAgreement] = createSignal(emptyGameSettings())
  const [saving, setSaving] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const [dirty, setDirty] = createSignal(false)
  const [editing, setEditing] = createSignal(false)
  const savedSettings = createMemo(
    () => ({ lobbyId: props.lobbyId, value: props.agreement, redDeath: props.redDeath, host: props.host }),
    {
      equals: (previous, next) =>
        previous.lobbyId === next.lobbyId &&
        previous.redDeath === next.redDeath &&
        previous.host === next.host &&
        sameGameSettingsAgreement(previous.value, next.value),
    },
  )
  createEffect(savedSettings, ({ value, redDeath, host }) => {
    setAgreement({ ...(value ?? emptyGameSettings(redDeath)), ruleset: redDeath ? 'red-death' : 'standard' })
    setDirty(!!value && value.ruleset !== (redDeath ? 'red-death' : 'standard'))
    if (!host) setEditing(false)
  })
  const ranked = () => agreement().playType === 'ranked' && !props.redDeath
  const rankedPlayers = () => rankedPlayerCount(props.mode, props.playerIds.length, props.targetSize)
  // Ranked applies its required values itself, so a roster change never makes the settings invalid.
  const shown = () => (ranked() ? fixRankedSettings(agreement(), rankedPlayers()) : agreement())
  // Settings are checked for the game the lobby will start; empty seats count as the players still to come.
  const validationRoster = () =>
    Array.from({ length: Math.max(rankedPlayers(), props.playerIds.length) }, (_, index) => ({
      playerId: props.playerIds[index] ?? `open-seat-${index}`,
    }))
  const validation = () =>
    validateRankedSettings({
      agreement: shown(),
      mode: props.mode,
      roster: validationRoster(),
      targetSize: props.targetSize,
      redDeath: props.redDeath,
      permanentAlly: props.permanentAlly,
    })
  // Seat count is checked when the draft starts, not here.
  const rankedIssues = () => validation().reasons.filter(issue => issue.field !== 'roster')
  const rankedStatus = () =>
    rankedIssues().length
      ? 'invalid'
      : validation().unknown.some(issue => issue.field !== 'mapScript')
        ? 'unknown'
        : 'valid'
  const comparison = () => compareGameSettingsObservation(shown(), props.observation)
  const preset = () => getAgreementPreset(shown())
  const changedFields = () => getChangedPresetFields(shown())
  const edit = (values: Partial<GameSettingsValues>) => {
    setAgreement(previous => ({ ...previous, values: { ...previous.values, ...values } }))
    setDirty(true)
  }
  const applyPreset = (id: string) => {
    setAgreement(previous => applyGameSettingsPreset(previous, id))
    setDirty(true)
    setEditing(true)
  }
  const choosePreset = (id: string) => {
    applyPreset(id)
    if (props.host) chooseLobbyPreset(id)
  }
  const toggleHutType = (id: HutTypeId, on: boolean) => {
    const chosen = new Set(agreement().values.hutTypes ?? [])
    if (on) chosen.add(id)
    else chosen.delete(id)
    edit({ hutTypes: HUT_TYPE_OPTIONS.map(option => option.id).filter(type => chosen.has(type)) })
  }
  const save = async () => {
    if (!props.host || !props.userId || saving()) return
    setSaving(true)
    setFailed(false)
    try {
      await activityApiPost(`/api/lobby/${props.mode}/config`, {
        lobbyId: props.lobbyId,
        userId: props.userId,
        gameSettings: { ...shown(), revision: (props.agreement?.revision ?? 0) + 1 },
      })
      setDirty(false)
      setEditing(false)
      props.onSaved()
    } catch (error) {
      console.error('Game settings save failed', error)
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  return (
    <section class="match-settings game-settings-panel" aria-label={t('game_settings')}>
      <div class="client-section-heading">
        <h2>{t('game_settings')}</h2>
      </div>
      <Show
        when={props.host && editing()}
        fallback={
          <>
            <dl class="game-settings-summary">
              <Show when={!props.redDeath && (props.host || knownGameSettings(shown().values).length)}>
                <div>
                  <dt>{t('settings_preset')}</dt>
                  <dd class="game-settings-preset-name">
                    {preset().label}
                    <Show when={changedFields().length}>
                      <Badge variant="gold">{t('settings_preset_changed')}</Badge>
                    </Show>
                  </dd>
                </div>
              </Show>
              <div>
                <dt>{t('match_type')}</dt>
                <dd>{t(agreement().playType === 'ranked' ? 'ranked' : 'normal')}</dd>
              </div>
              <For each={props.redDeath ? [] : knownGameSettings(shown().values)}>
                {field => (
                  <div>
                    <dt>{t(settingLabels[field])}</dt>
                    <dd>{displaySetting(field, shown().values)}</dd>
                  </div>
                )}
              </For>
            </dl>
            <Show when={props.redDeath}>
              <p class="client-muted">{t('red_death_settings')}</p>
            </Show>
            <Show when={!props.host && !props.redDeath && !knownGameSettings(shown().values).length}>
              <p class="client-muted">{t('lobby_settings_empty')}</p>
            </Show>
            <Show when={props.host}>
              <div class="client-actions">
                <Button variant="quiet" onClick={() => setEditing(true)}>
                  {t('lobby_edit_settings')}
                </Button>
                <Show when={!props.redDeath && changedFields().length}>
                  <Button variant="quiet" onClick={() => applyPreset(preset().id)}>
                    {t('settings_preset_reset')}
                  </Button>
                </Show>
              </div>
            </Show>
          </>
        }
      >
        <fieldset disabled={saving()}>
          <Show when={!props.redDeath}>
            <div class="game-settings-preset">
              <div class="game-settings-preset-head">
                <span class="civup-field-label">{t('settings_preset')}</span>
                <Show when={changedFields().length}>
                  <Badge variant="gold">{t('settings_preset_changed')}</Badge>
                  <Button variant="quiet" size="sm" onClick={() => applyPreset(preset().id)}>
                    {t('settings_preset_reset')}
                  </Button>
                </Show>
              </div>
              <Dropdown
                ariaLabel={t('settings_preset')}
                disabled={saving()}
                value={preset().id}
                options={GAME_SETTINGS_PRESETS.map(option => ({ value: option.id, label: option.label }))}
                onChange={choosePreset}
              />
            </div>
          </Show>
          <Dropdown
            label={t('match_type')}
            disabled={saving()}
            value={agreement().playType}
            options={[
              { value: 'normal', label: t('normal') },
              { value: 'ranked', label: t('ranked'), disabled: props.rankedAvailable === false },
            ]}
            onChange={value => {
              setAgreement(previous => ({ ...previous, playType: value as 'normal' | 'ranked' }))
              setDirty(true)
            }}
          />
          <Show when={props.rankedAvailable === false}>
            <p class="cu-muted">{t('ranked_off_season')}</p>
          </Show>
          <Show when={ranked()}>
            <p class="client-muted">{t('ranked_locked_settings')}</p>
          </Show>
          <Show when={!props.redDeath} fallback={<p>{t('red_death_settings')}</p>}>
            <div class="match-settings-grid">
              <Dropdown
                label={t('huts')}
                disabled={saving()}
                options={hutFrequencyChoices(shown().values.hutFrequencyMultiplier, ranked())}
                value={String(shown().values.hutFrequencyMultiplier ?? '')}
                onChange={value => edit({ hutFrequencyMultiplier: value === '' ? null : Number(value) })}
              />
              <div class="civup-field">
                <span class="civup-field-label">{t('hut_types')}</span>
                <div class="game-settings-hut-types">
                  <span>{hutTypeSummary(shown().values.hutTypes)}</span>
                  <Menu
                    label={t('hut_types_choose')}
                    icon={<span class="i-ph:list-checks-bold" aria-hidden="true" />}
                    content={() => (
                      <div class="game-settings-hut-list" onKeyDown={moveFocus}>
                        <For each={HUT_TYPE_OPTIONS}>
                          {option => (
                            <Switch
                              label={option.label}
                              checked={() => shown().values.hutTypes?.includes(option.id) ?? false}
                              onChange={checked => toggleHutType(option.id, checked)}
                            />
                          )}
                        </For>
                      </div>
                    )}
                  />
                </div>
              </div>
              <TextInput
                label={t('city_states')}
                disabled={ranked()}
                type="number"
                min="0"
                step="1"
                value={shown().values.cityStateCount ?? ''}
                onInput={event =>
                  edit({ cityStateCount: event.currentTarget.value === '' ? null : Number(event.currentTarget.value) })
                }
              />
              <Dropdown
                label={t('map_size')}
                disabled={saving() || ranked()}
                options={[
                  { value: '', label: t('lobby_choose_setting') },
                  ...(['duel', 'tiny', 'small', 'standard', 'large', 'huge'] as const).map(value => ({
                    value,
                    label: t(`size_${value}`),
                  })),
                ]}
                value={shown().values.mapSize ?? ''}
                onChange={value => edit({ mapSize: (value || null) as GameSettingsValues['mapSize'] })}
              />
              <Dropdown
                label={t('map')}
                disabled={saving()}
                options={[
                  { value: '', label: t('map_from_vote') },
                  ...MAP_VOTE_MAPS.filter(
                    map =>
                      map.id !== 'random' &&
                      getMapVotePositions(map.mapScript, props.mode).some(position => position.id === map.mapType),
                  ).map(map => ({
                    value: map.id,
                    label: [map.name, map.badgeLeft, map.badgeRight].filter(Boolean).join(' '),
                  })),
                ]}
                value={
                  MAP_VOTE_MAPS.find(
                    map => map.mapType === shown().values.mapType && map.mapScript === shown().values.mapScript,
                  )?.id ?? ''
                }
                onChange={value => {
                  const map = MAP_VOTE_MAPS.find(candidate => candidate.id === value)
                  edit({ mapType: map?.mapType ?? null, mapScript: map?.mapScript ?? null })
                }}
              />
              <Dropdown
                label={t('ridges')}
                disabled={saving()}
                options={choices(RIDGE_OPTIONS, shown().values.ridges)}
                value={shown().values.ridges ?? ''}
                onChange={value => edit({ ridges: value || null })}
              />
              <Tooltip content={t('bcy_hint')} class="w-full">
                {trigger => (
                  <div {...trigger}>
                    <Dropdown
                      label={t('bcy')}
                      disabled={saving()}
                      options={choices(BCY_OPTIONS, shown().values.bcy)}
                      value={shown().values.bcy ?? ''}
                      onChange={value => edit({ bcy: (value || null) as GameSettingsValues['bcy'] })}
                    />
                  </div>
                )}
              </Tooltip>
              <Dropdown
                label={t('mph_timer')}
                disabled={saving()}
                options={choices(TURN_TIMER_OPTIONS, shown().values.turnTimer)}
                value={shown().values.turnTimer ?? ''}
                onChange={value => edit({ turnTimer: value || null })}
              />
              <Dropdown
                label={t('settler_capture')}
                disabled={saving()}
                options={choices(SETTLER_CAPTURE_OPTIONS, shown().values.settlerCapture)}
                value={shown().values.settlerCapture ?? ''}
                onChange={value => edit({ settlerCapture: (value || null) as GameSettingsValues['settlerCapture'] })}
              />
              <div class="civup-field">
                <span class="civup-field-label">{t('disasters')}</span>
                <div class="game-settings-disasters">
                  <Slider
                    ariaLabel={t('disasters')}
                    min={0}
                    max={4}
                    step={1}
                    value={shown().values.disasterLevel ?? 0}
                    onInput={value => edit({ disasterLevel: value as GameSettingsValues['disasterLevel'] })}
                  />
                  <span>{String(shown().values.disasterLevel ?? '—')}</span>
                </div>
              </div>
              <For
                each={
                  [
                    ['scoreVictory', 'score_victory'],
                    ['scienceVictory', 'science_victory'],
                    ['dominationVictory', 'domination_victory'],
                    ['cultureVictory', 'culture_victory'],
                    ['diplomaticVictory', 'diplomatic_victory'],
                    ['religiousVictory', 'religious_victory'],
                  ] as const
                }
              >
                {([field, label]) => (
                  <Dropdown
                    label={t(label)}
                    disabled={saving() || (ranked() && RANKED_VICTORIES.includes(field))}
                    options={[
                      { value: '', label: t('lobby_choose_setting') },
                      { value: 'true', label: t('enabled') },
                      { value: 'false', label: t('disabled') },
                    ]}
                    value={shown().values[field] == null ? '' : String(shown().values[field])}
                    onChange={value => edit({ [field]: value === '' ? null : value === 'true' })}
                  />
                )}
              </For>
              <For
                each={
                  [
                    ['seaLevel', 'sea_level'],
                    ['teamSpawns', 'team_spawns'],
                  ] as const
                }
              >
                {([field, label]) => (
                  <TextInput
                    label={t(label)}
                    value={shown().values[field] ?? ''}
                    onInput={event => edit({ [field]: event.currentTarget.value.trim() || null })}
                  />
                )}
              </For>
              <Dropdown
                label={t('wraparound')}
                disabled={saving()}
                options={[
                  { value: '', label: t('map_default') },
                  { value: 'disabled', label: t('no_wrap') },
                  { value: 'enabled', label: t('wrap') },
                ]}
                value={
                  shown().values.wraparound === 'enabled' || shown().values.wraparound === 'disabled'
                    ? shown().values.wraparound!
                    : ''
                }
                onChange={value => edit({ wraparound: (value || null) as GameSettingsValues['wraparound'] })}
              />
              <For
                each={
                  [
                    ['bannedWonders', 'banned_wonders'],
                    ['bannedPantheons', 'banned_pantheons'],
                    ['autoBannedLeaders', 'auto_banned_leaders'],
                    ['cityStates', 'selected_city_states'],
                  ] as const
                }
              >
                {([field, label]) => (
                  <TextInput
                    label={t(label)}
                    value={shown().values[field]?.join(', ') ?? ''}
                    onInput={event =>
                      edit({
                        [field]: event.currentTarget.value
                          .split(',')
                          .map(value => value.trim())
                          .filter(Boolean),
                      })
                    }
                  />
                )}
              </For>
            </div>
          </Show>
          <Button variant="secondary" type="button" disabled={!dirty() || saving()} onClick={() => void save()}>
            {t(saving() ? 'saving' : 'save_settings')}
          </Button>
          <Button
            variant="quiet"
            disabled={saving()}
            onClick={() => {
              setAgreement({
                ...(props.agreement ?? emptyGameSettings(props.redDeath)),
                ruleset: props.redDeath ? 'red-death' : 'standard',
              })
              setDirty(!!props.agreement && props.agreement.ruleset !== (props.redDeath ? 'red-death' : 'standard'))
              setEditing(false)
            }}
          >
            {t('cancel')}
          </Button>
        </fieldset>
      </Show>
      <Show when={agreement().playType === 'ranked'}>
        <p class={rankedStatus() === 'invalid' ? 'text-danger' : 'client-muted'}>
          {t(
            rankedStatus() === 'invalid'
              ? 'ranked_invalid'
              : rankedStatus() === 'unknown'
                ? 'settings_incomplete'
                : 'ranked_eligible',
          )}
        </p>
        <Show when={rankedIssues().length}>
          <ul>
            <For each={rankedIssues()}>{issue => <li>{issue.message}</li>}</For>
          </ul>
        </Show>
        <Show when={props.host && rankedStatus() === 'invalid'}>
          <div class="client-actions">
            <Button
              type="button"
              variant="quiet"
              disabled={saving()}
              onClick={() => {
                setAgreement(value => ({ ...value, playType: 'normal' }))
                setDirty(true)
                setEditing(true)
              }}
            >
              {t('switch_normal')}
            </Button>
          </div>
        </Show>
      </Show>
      <Show when={props.observation}>
        <p class="client-muted">
          {t(
            comparison().status === 'matching'
              ? 'observed_matching'
              : comparison().status === 'conflicting'
                ? 'observed_conflicting'
                : 'observed_unknown',
          )}
        </p>
        <Show when={props.observation}>
          {observation => (
            <div class="match-observations">
              <time datetime={new Date(observation().observedAt).toISOString()}>
                {new Date(observation().observedAt).toLocaleString()}
              </time>
              <table>
                <thead>
                  <tr>
                    <th>{t('game_settings')}</th>
                    <th>{t('agreed_settings')}</th>
                    <th>{t('observed_settings')}</th>
                  </tr>
                </thead>
                <tbody>
                  <For each={Object.keys(settingLabels) as (keyof GameSettingsValues)[]}>
                    {field => (
                      <Show when={shown().values[field] != null || observation().values[field] != null}>
                        <tr class={comparison().fields.includes(field) ? 'text-danger' : ''}>
                          <th>{t(settingLabels[field])}</th>
                          <td>{displaySetting(field, shown().values)}</td>
                          <td>{displaySetting(field, observation().values)}</td>
                        </tr>
                      </Show>
                    )}
                  </For>
                </tbody>
              </table>
            </div>
          )}
        </Show>
      </Show>
      <Show when={failed()}>
        <p role="alert">{t('settings_failed')}</p>
      </Show>
    </section>
  )
}
