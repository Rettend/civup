import type { LobbyPreview } from '../platform/companion'
import type { MessageKey } from './i18n'
import type { AllianceId, GameSettingsValues, HutTypeId } from '@civup/game'
import { For, Show } from 'solid-js'
import { getLeaders, HUT_TYPE_OPTIONS, MAP_SCRIPT_BY_ID } from '@civup/game'
import { IconButton } from '~/client/components/ui/IconButton'
import { Tooltip } from '~/client/components/ui/Tooltip'
import { CivIcon } from '../components/icons/CivIcon'
import { LeaderPortrait } from '../components/stats/Identity'
import { t } from './i18n'
import { leaderIdForType } from './leader-types'
import { labels, settingText } from './MatchGameSettings'
import './civ-lobby.css'

/** A place in Civ. Without a status, nobody has checked it against an open lobby. */
export type Seat = Omit<LobbyPreview['seats'][number], 'status' | 'slot'> &
  Partial<Pick<LobbyPreview['seats'][number], 'status' | 'slot'>>
type Field =
  | LobbyPreview['differences'][number]['field']
  | 'alliancesOff'
  | 'alliancesOn'
  | 'victoriesOff'
  | 'victoriesOn'
  | 'hutTypesOff'
  | 'hutTypesOn'

const STATUS: Record<NonNullable<Seat['status']>, { icon: string; key: MessageKey }> = {
  matched: { icon: 'i-ph:check-circle-fill', key: 'lobby_matched' },
  missing: { icon: 'i-ph:user-circle-dashed', key: 'lobby_missing' },
  waiting: { icon: 'i-ph:hourglass-medium', key: 'lobby_waiting' },
  moving: { icon: 'i-ph:arrows-down-up', key: 'lobby_moving' },
  blocked: { icon: 'i-ph:hourglass-medium', key: 'lobby_waiting' },
  leader: { icon: 'i-ph:arrows-left-right', key: 'lobby_wrong_leader' },
  team: { icon: 'i-ph:flag-banner-duotone', key: 'lobby_wrong_team' },
  position: { icon: 'i-ph:arrows-down-up', key: 'lobby_wrong_slot' },
  unknown: { icon: 'i-ph:question', key: 'lobby_check_leader' },
}
const FIELDS: Record<Field, MessageKey> = {
  ...labels,
  ruleset: 'stats_ruleset',
  preset: 'settings_preset',
  huts: 'lobby_huts',
  alliances: 'lobby_alliances_on',
  alliancesOff: 'lobby_alliances_off',
  alliancesOn: 'lobby_alliances_on',
  victoriesOff: 'lobby_victories_off',
  victoriesOn: 'lobby_victories_on',
  hutTypesOff: 'lobby_hut_types_off',
  hutTypesOn: 'lobby_hut_types_on',
}
const VICTORIES: Partial<Record<Field, MessageKey>> = {
  scoreVictory: 'victory_score',
  scienceVictory: 'victory_science',
  dominationVictory: 'victory_domination',
  cultureVictory: 'victory_culture',
  diplomaticVictory: 'victory_diplomatic',
  religiousVictory: 'victory_religious',
}
const ALLIANCES: Record<AllianceId, MessageKey> = {
  military: 'alliance_military',
  cultural: 'alliance_cultural',
  religious: 'alliance_religious',
  economic: 'alliance_economic',
  research: 'alliance_research',
}
const FIELD_ICONS: Partial<Record<Field, string>> = {
  speed: 'ICON_TURN',
  startingEra: 'ICON_GLORY_NORMAL_AGE',
  cityStateCount: 'ICON_ENVOY',
  cityStates: 'ICON_ENVOY',
  huts: 'i-ph:gift-duotone',
  hutTypes: 'i-ph:gift-duotone',
  hutTypesOff: 'i-ph:gift-duotone',
  hutTypesOn: 'i-ph:gift-duotone',
  alliancesOff: 'i-ph:handshake',
  alliancesOn: 'i-ph:handshake',
  victoriesOff: 'i-ph:trophy',
  victoriesOn: 'i-ph:trophy',
  teamSpawns: 'i-ph:users-three',
  wraparound: 'i-ph:globe-hemisphere-west',
  seaLevel: 'i-ph:waves',
  ridges: 'i-ph:mountains',
  hutFrequencyMultiplier: 'i-ph:gift-duotone',
  turnTimer: 'i-ph:timer',
  mapSize: 'i-ph:arrows-out-simple',
  disasterLevel: 'i-ph:tornado',
  barbarians: 'i-ph:sword',
}

const HUT_ICONS: Record<HutTypeId, string> = {
  'builders': 'ICON_UNIT_BUILDER',
  'civics': 'ICON_CULTURE',
  'diplomatic-favor': 'ICON_FAVOR',
  'envoys': 'ICON_ENVOY',
  'eurekas': 'ICON_TECHBOOSTED',
  'experience': 'ICON_PROMOTION',
  'faith': 'ICON_FAITH',
  'gold': 'ICON_GOLD',
  'governor-titles': 'ICON_GOVERNOR',
  'healing': 'i-ph:first-aid',
  'inspirations': 'ICON_CIVICBOOSTED',
  'population': 'ICON_CITIZEN',
  'relics': 'ICON_GREATWORK_RELIC',
  'scouts': 'ICON_UNIT_SCOUT',
  'settlers': 'ICON_UNIT_SETTLER',
  'strategic-resources': 'ICON_RESOURCE_IRON',
  'technologies': 'ICON_SCIENCE',
  'traders': 'ICON_UNIT_TRADER',
}

const leaderIds = new Map<string, string>()
function leaderIdForName(name: string | null) {
  if (!name) return null
  if (!leaderIds.size)
    for (const leader of [...getLeaders('beta'), ...getLeaders()]) leaderIds.set(leader.name, leader.id)
  return leaderIds.get(name) ?? null
}

export interface SettingRow {
  field: Field
  value: string
  manual?: boolean
  image?: string
  /** A list the host has to read in full. */
  wide?: boolean
  /** Shown as icons, with `value` as their names. */
  huts?: HutTypeId[]
}

const hutLabel = (id: HutTypeId) => HUT_TYPE_OPTIONS.find(option => option.id === id)!.label

export function hutRow(
  field: 'hutTypes' | 'hutTypesOff' | 'hutTypesOn',
  huts: HutTypeId[],
  manual = false,
): SettingRow {
  return { field, value: huts.map(hutLabel).join(', '), huts, manual, wide: huts.length > 9 }
}

/** One tile naming the victories to turn off, and another for any that Civ has off but the match needs. */
export function victoryRows(victories: { field: Field; on: boolean; manual?: boolean }[]): SettingRow[] {
  return [false, true].flatMap(on => {
    const changed = victories.filter(victory => victory.on === on)
    if (!changed.length) return []
    return {
      field: on ? ('victoriesOn' as const) : ('victoriesOff' as const),
      value: changed.map(victory => t(VICTORIES[victory.field]!)).join(', '),
      manual: changed.some(victory => victory.manual),
    }
  })
}
/** One tile naming the alliances to allow, and another for those to turn off. */
export function allianceRows(alliances: { id: AllianceId; on: boolean; manual?: boolean }[]): SettingRow[] {
  return [false, true].flatMap(on => {
    const changed = alliances.filter(alliance => alliance.on === on)
    if (!changed.length) return []
    return {
      field: on ? ('alliancesOn' as const) : ('alliancesOff' as const),
      value: changed.map(alliance => t(ALLIANCES[alliance.id])).join(', '),
      manual: changed.some(alliance => alliance.manual),
    }
  })
}
export const isVictory = (field: Field) => field in VICTORIES

export function settingRow(
  field: LobbyPreview['differences'][number]['field'],
  value: NonNullable<GameSettingsValues[keyof GameSettingsValues]>,
  manual = false,
): SettingRow {
  return {
    field,
    value:
      field === 'ruleset' || field === 'preset' || field === 'huts' || field === 'alliances'
        ? typeof value === 'boolean'
          ? t(value ? 'enabled' : 'disabled')
          : String(value)
        : settingText(field, value),
    image: field === 'mapScript' ? MAP_SCRIPT_BY_ID[value as keyof typeof MAP_SCRIPT_BY_ID]?.imageUrl : undefined,
    manual,
  }
}

export function differenceRows(rows: LobbyPreview['differences']): SettingRow[] {
  const result = rows
    .filter(
      (row, i) =>
        row.field !== 'hutTypes' &&
        row.field !== 'alliances' &&
        !isVictory(row.field) &&
        row.display !== 'map-default' &&
        rows.findIndex(other => other.field === row.field) === i,
    )
    .map(row => settingRow(row.field, row.display as GameSettingsValues['speed'] & {}, row.manual))
  const victories = rows
    .filter(row => isVictory(row.field))
    .map(row => ({ field: row.field, on: row.enabled, manual: row.manual }))
  const huts = [false, true].flatMap(on => {
    const changed = rows.filter(row => row.field === 'hutTypes' && row.enabled === on)
    const ids = HUT_TYPE_OPTIONS.filter(option => changed.some(row => row.display === option.label)).map(o => o.id)
    return ids.length
      ? hutRow(
          on ? 'hutTypesOn' : 'hutTypesOff',
          ids,
          changed.some(row => row.manual),
        )
      : []
  })
  const alliances = rows
    .filter(row => row.field === 'alliances')
    .map(row => ({ id: row.display as AllianceId, on: row.enabled, manual: row.manual }))
  return [...result, ...allianceRows(alliances), ...victoryRows(victories), ...huts]
}

/** `left` holds the settings Civ still has to take, while the others stay in place with a check. */
export function SettingTiles(props: { rows: SettingRow[]; left?: SettingRow[] }) {
  const done = (row: SettingRow) => Boolean(props.left && !props.left.some(other => other.field === row.field))
  return (
    <div class="civ-lobby-diffs">
      <For each={props.rows} keyed={row => row.field}>
        {row => (
          <div class="civ-lobby-diff" data-wide={row().wide || undefined} data-done={done(row()) || undefined}>
            <span class="civ-lobby-diff-icon">
              <Show
                when={row().image}
                fallback={<FieldIcon id={FIELD_ICONS[row().field] ?? 'i-ph:sliders-horizontal'} />}
              >
                {image => <img class="civ-lobby-map" src={image()} alt="" />}
              </Show>
              <Show when={props.left}>
                <span
                  class="civ-lobby-diff-check i-ph:check-circle-fill"
                  role={done(row()) ? 'img' : undefined}
                  aria-label={done(row()) ? t('lobby_matched') : undefined}
                  aria-hidden={done(row()) ? undefined : 'true'}
                />
              </Show>
            </span>
            <span class="civ-lobby-diff-text">
              <span>{t(FIELDS[row().field])}</span>
              <Show when={row().huts} fallback={<strong>{row().value}</strong>}>
                {huts => (
                  <Tooltip
                    content={
                      <span class="civ-lobby-hut-names">
                        <For each={huts()}>
                          {hut => (
                            <span>
                              <FieldIcon id={HUT_ICONS[hut]} />
                              {hutLabel(hut)}
                            </span>
                          )}
                        </For>
                      </span>
                    }
                  >
                    {trigger => (
                      <span {...trigger} class="civ-lobby-huts" role="img" tabindex="0" aria-label={row().value}>
                        <For each={huts()}>{hut => <FieldIcon id={HUT_ICONS[hut]} />}</For>
                      </span>
                    )}
                  </Tooltip>
                )}
              </Show>
            </span>
            <Show when={row().manual}>
              <Tooltip content={t('lobby_manual')} side="left">
                {trigger => (
                  <span
                    {...trigger}
                    class="civ-lobby-manual i-ph:hand-pointing-duotone"
                    role="img"
                    tabindex="0"
                    aria-label={t('lobby_manual')}
                  />
                )}
              </Tooltip>
            </Show>
          </div>
        )}
      </For>
    </div>
  )
}

function FieldIcon(props: { id: string }) {
  return (
    <Show
      when={props.id.startsWith('ICON_')}
      fallback={<span class={`civ-lobby-field-icon ${props.id}`} aria-hidden="true" />}
    >
      <CivIcon id={props.id} size={18} />
    </Show>
  )
}

/** Whether a row starts a swap, cancels it or finishes it. Null when the viewer cannot move it. */
export type Swap = 'start' | 'cancel' | 'finish' | null

export function swapFor(
  lobby: { order?: number | null; host?: boolean; seats: Seat[] },
  from: number | null,
  seat: Seat,
): Swap {
  if (lobby.order == null) return null
  const allowed = (a: Seat, b: Seat) =>
    a.lobbySlot !== b.lobbySlot && (lobby.host || ((a.own || b.own) && a.team != null && a.team === b.team))
  const source = lobby.seats.find(other => other.lobbySlot === from)
  if (source) return source.lobbySlot === seat.lobbySlot ? 'cancel' : allowed(source, seat) ? 'finish' : null
  return (lobby.host || seat.own) && lobby.seats.some(other => allowed(seat, other)) ? 'start' : null
}

export function SeatRow(props: { seat: Seat; swap: Swap; busy: boolean; onSwap: () => void }) {
  const name = () => props.seat.player ?? t('player')
  return (
    <div
      class="civ-lobby-seat"
      data-team={props.seat.team === 0 || props.seat.team === 1 ? props.seat.team + 1 : undefined}
      data-status={props.seat.status}
      data-own={props.seat.own || undefined}
      data-swap={props.swap ?? undefined}
    >
      <span class="civ-lobby-slot cu-num">{props.seat.place + 1}</span>
      <span class="civ-lobby-portrait">
        <LeaderPortrait leaderId={leaderIdForName(props.seat.leader)} size={32} plain />
      </span>
      <span class="civ-lobby-who">
        <strong>{name()}</strong>
        <span>{props.seat.leader ?? t('bridge_unknown')}</span>
      </span>
      <span class="civ-lobby-status" data-tone={props.seat.status === 'matched' ? 'good' : 'warn'}>
        <LeaderPortrait leaderId={leaderIdForType(props.seat.actual)} size={20} plain />
        <Show when={props.seat.status}>
          {status => (
            <Show
              when={status() !== 'matched'}
              fallback={<span class={STATUS[status()].icon} role="img" aria-label={t(STATUS[status()].key)} />}
            >
              <span class={STATUS[status()].icon} aria-hidden="true" />
              <span>
                {props.seat.waitingFor
                  ? t('lobby_waiting_for', { player: props.seat.waitingFor })
                  : t(STATUS[status()].key)}
              </span>
            </Show>
          )}
        </Show>
      </span>
      <span class="civ-lobby-place">
        <Show when={props.seat.slot != null && props.seat.slot !== props.seat.place}>
          <span class="cu-num">
            {t('recording_slot')} {props.seat.slot! + 1}
          </span>
        </Show>
        <Show when={props.swap}>
          <IconButton
            label={t(props.swap === 'finish' ? 'lobby_swap_with' : 'lobby_swap', { player: name() })}
            size="sm"
            class="civ-lobby-swap"
            aria-pressed={props.swap === 'finish' ? undefined : props.swap === 'cancel' ? 'true' : 'false'}
            disabled={props.busy}
            onClick={() => props.onSwap()}
          >
            <span class="i-ph:swap" aria-hidden="true" />
          </IconButton>
        </Show>
      </span>
    </div>
  )
}
