import type { DraftState, GameMode, TeamComposition, TeamStatKey, TeamStatTurn, TeamTag, TeamTagId } from '@civup/game'
import type { MessageKey } from '~/client/client/i18n'
import { createMemo, createSignal, For, Show } from 'solid-js'
import { analyzeTeamComposition, getLeaderMap, isRedDeathFormatId, TEAM_STAT_KEYS, TEAM_STAT_TURNS } from '@civup/game'
import { t } from '~/client/client/i18n'
import { formatStatistic } from '~/client/client/StatisticsChart'
import { cn } from '~/client/lib/css'
import { draftStore, isHiddenDraftComplete } from '~/client/stores'
import { LeaderPortrait } from '../stats/Identity'
import { Dialog } from '../ui/Dialog'
import { Tabs } from '../ui/Tabs'
import { Tooltip } from '../ui/Tooltip'
import { KeywordPill, SplitBar } from '../viz'
import './draft-info.css'

const STATS: Record<TeamStatKey, { icon: string; label: MessageKey }> = {
  science: { icon: 'ICON_SCIENCE', label: 'team_comp_stat_science' },
  culture: { icon: 'ICON_CULTURE', label: 'team_comp_stat_culture' },
  production: { icon: 'ICON_PRODUCTION', label: 'team_comp_stat_production' },
  faith: { icon: 'ICON_FAITH', label: 'team_comp_stat_faith' },
  goldNet: { icon: 'ICON_GOLD', label: 'team_comp_stat_gold' },
  militaryStrength: { icon: 'ICON_STRENGTH', label: 'team_comp_stat_military' },
}

const TAG_ICONS: Record<TeamTagId, string> = {
  'strong-frontline': 'ICON_ARMY',
  'weak-frontline': 'ICON_DISTRICT_ENCAMPMENT',
  'early-pressure': 'ICON_STRENGTH',
  'slow-start': 'ICON_TURN',
  'late-scaling': 'ICON_GLORY_GOLDEN_AGE',
  'culture-threat': 'ICON_TOURISM',
  'low-culture': 'ICON_CULTURE',
  'tech-lead': 'ICON_DISTRICT_CAMPUS',
  'science-threat': 'ICON_SCIENCE',
  'gold-support': 'ICON_GOLD',
  'gold-hungry': 'ICON_GOLD',
  'city-states': 'ICON_ENVOY',
  'diplomacy': 'ICON_FAVOR',
  'faith': 'ICON_FAITH',
  'great-people': 'ICON_GREATPERSON',
  'naval': 'ICON_DISTRICT_HARBOR',
  'cavalry': 'ICON_UNIT_HORSEMAN_PORTRAIT',
  'defensive': 'ICON_GOVERNOR_THE_DEFENDER',
  'admiral-race': 'ICON_GREATADMIRAL',
  'writer-race': 'ICON_GREATWRITER',
}

/** Below this many recorded games behind a team's total, the bars stay grey. */
const MIN_GAMES = 10

const tagKey = (id: TeamTagId) => `team_tag_${id.replaceAll('-', '_')}` as MessageKey
const tagDetailKey = (id: TeamTagId) => `team_tag_${id.replaceAll('-', '_')}_detail` as MessageKey
const message = (key: MessageKey) => (t as (key: MessageKey) => string)(key)

type DraftPicks = Pick<DraftState, 'seats' | 'picks'>

export interface CompositionSeat {
  leaderId: string | null
  player: string
}

/** Seats of both sides of a two-sided draft, in seat order; null when the draft does not have exactly two sides. */
export function draftTeamSeats(state: DraftPicks): [CompositionSeat[], CompositionSeat[]] | null {
  const sideOf = (seatIndex: number) => state.seats[seatIndex]?.team ?? (state.seats.length === 2 ? seatIndex : null)
  const sides = new Set(state.seats.map((_, index) => sideOf(index)))
  if (sides.size !== 2 || !sides.has(0) || !sides.has(1)) return null
  const seats = draftPlayerSeats(state)
  return [seats.filter((_, index) => sideOf(index) === 0), seats.filter((_, index) => sideOf(index) === 1)]
}

/** Every seat with its picked leader, in seat order. */
export function draftPlayerSeats(state: DraftPicks): CompositionSeat[] {
  return state.seats.map((seat, seatIndex) => ({
    leaderId: state.picks.find(pick => pick.seatIndex === seatIndex)?.civId ?? null,
    player: seat.displayName,
  }))
}

export interface DraftCompositionData {
  kind: 'teams' | 'ffa'
  teams: TeamComposition[]
  /** Seats of each entry in `teams` */
  seats: CompositionSeat[][]
  version: 'live' | 'beta'
}

/** Composition of the current draft, or null when the format has none. Teams without picks have no tags yet. */
export function createDraftComposition(mode: () => GameMode) {
  return createMemo<DraftCompositionData | null>(() => {
    const state = draftStore.state
    if (!state || state.civBlitz || isRedDeathFormatId(state.formatId) || isHiddenDraftComplete()) return null
    const version = draftStore.leaderDataVersion
    const ffa = mode() === 'ffa'
    const seats = ffa ? draftPlayerSeats(state).map(seat => [seat]) : draftTeamSeats(state)
    if (!seats?.length) return null
    return {
      kind: ffa ? 'ffa' : 'teams',
      teams: analyzeTeamComposition({
        mode: mode(),
        teams: seats.map(team => team.flatMap(seat => seat.leaderId ?? [])),
        teamSize: ffa ? 1 : seats[0]!.length,
        leaders: getLeaderMap(version),
      }),
      seats,
      version,
    }
  })
}

const titleKey = (data: DraftCompositionData): MessageKey =>
  data.kind === 'ffa' ? 'team_comp_ffa_label' : 'team_comp_label'

/** Quiet round button for the draft controls that opens the composition of both teams in a dialog. */
export function TeamCompositionButton(props: { mode: GameMode; class?: string }) {
  const composition = createDraftComposition(() => props.mode)
  const [open, setOpen] = createSignal(false)
  return (
    <Show when={composition()}>
      {data => (
        <span class={cn('draft-info-trigger', props.class)}>
          <Tooltip content={message(titleKey(data()))}>
            {trigger => (
              <button
                {...trigger}
                type="button"
                class="text-xs text-fg-muted font-medium px-3 py-1.5 border border-border rounded-full bg-bg-subtle flex cursor-pointer pointer-events-auto transition-colors items-center hover:text-fg hover:bg-bg-muted"
                aria-label={message(titleKey(data()))}
                aria-haspopup="dialog"
                onClick={() => setOpen(true)}
              >
                <span class="i-ph-users-three-bold text-sm" aria-hidden="true" />
              </button>
            )}
          </Tooltip>
          <Dialog
            open={open()}
            wide
            title={message(titleKey(data()))}
            closeLabel={t('close')}
            onClose={() => setOpen(false)}
          >
            <CompositionView data={data()} />
          </Dialog>
        </span>
      )}
    </Show>
  )
}

/** Side panel next to the draft board on wide layouts; sections stack, so other match info can join later. */
export function DraftInfoPanel(props: { mode: GameMode }) {
  const composition = createDraftComposition(() => props.mode)
  return (
    <Show when={composition()}>
      {data => (
        <aside class="draft-info-panel">
          <section aria-label={message(titleKey(data()))}>
            <CompositionView data={data()} />
          </section>
        </aside>
      )}
    </Show>
  )
}

/** Inline composition for the completed draft summary. */
export function CompletedDraftComposition(props: { mode: GameMode }) {
  const composition = createDraftComposition(() => props.mode)
  return (
    <Show when={composition()}>
      {data => (
        <section class="completed-draft-composition" aria-label={message(titleKey(data()))}>
          <CompositionView data={data()} />
        </section>
      )}
    </Show>
  )
}

export function CompositionView(props: { data: DraftCompositionData }) {
  return (
    <div class="team-comp">
      <Show when={props.data.kind === 'teams'} fallback={<PlayerRows data={props.data} />}>
        <div class="team-comp-layout" data-size={props.data.seats[0]!.length}>
          <TeamColumn data={props.data} index={0} />
          <TeamColumn data={props.data} index={1} />
          <TeamBars teams={props.data.teams} />
        </div>
      </Show>
    </div>
  )
}

function Seat(props: { seat: CompositionSeat; data: DraftCompositionData }) {
  const name = () => getLeaderMap(props.data.version).get(props.seat.leaderId ?? '')?.name
  return (
    <div class="team-comp-seat" data-leader={props.seat.leaderId ?? undefined}>
      <Show when={props.seat.leaderId} fallback={<span class="team-comp-empty" aria-hidden="true" />}>
        {id => <LeaderPortrait leaderId={id()} version={props.data.version} size={48} plain />}
      </Show>
      <span class="team-comp-seat-text">
        <Show when={name()}>
          <span class="team-comp-leader">{name()}</span>
        </Show>
        <span class="team-comp-player">{props.seat.player}</span>
      </span>
    </div>
  )
}

function TeamColumn(props: { data: DraftCompositionData; index: 0 | 1 }) {
  return (
    <section class="team-comp-team" data-team={props.index + 1} aria-label={`${t('stats_team')} ${props.index + 1}`}>
      <div class="team-comp-seats">
        <For each={props.data.seats[props.index]}>{seat => <Seat seat={seat} data={props.data} />}</For>
      </div>
      <Tags tags={props.data.teams[props.index]!.tags} data={props.data} />
    </section>
  )
}

function PlayerRows(props: { data: DraftCompositionData }) {
  return (
    <div class="team-comp-players">
      <For each={props.data.seats}>
        {(seats, index) => (
          <div class="team-comp-row" data-player={index()}>
            <Seat seat={seats[0]!} data={props.data} />
            <Tags tags={props.data.teams[index()]!.tags} data={props.data} />
          </div>
        )}
      </For>
    </div>
  )
}

function Tags(props: { tags: TeamTag[]; data: DraftCompositionData }) {
  const tags = () => [
    ...props.tags.filter(tag => tag.polarity === 'positive'),
    ...props.tags.filter(tag => tag.polarity === 'negative'),
  ]
  const fact = (tag: TeamTag) => {
    const leaders = getLeaderMap(props.data.version)
    const names = tag.leaderIds.map(id => leaders.get(id)?.name ?? id)
    const detail = message(tagDetailKey(tag.id))
    return props.data.kind === 'teams' && tag.polarity === 'positive' && names.length ? names.join(', ') : detail
  }
  return (
    <div class="cu-kws team-comp-tags">
      <For each={tags()}>
        {tag => (
          <span class="team-comp-tag" data-tag={tag.id} data-polarity={tag.polarity}>
            <KeywordPill
              icon={TAG_ICONS[tag.id]}
              label={message(tagKey(tag.id))}
              tone={tag.polarity === 'positive' ? 'good' : 'bad'}
              fact={fact(tag)}
            />
          </span>
        )}
      </For>
    </div>
  )
}

function TeamBars(props: { teams: TeamComposition[] }) {
  const [turn, setTurn] = createSignal<TeamStatTurn>(50)
  const stat = (index: 0 | 1, key: TeamStatKey, at = turn()) => props.teams[index]!.stats.byTurn[at][key]
  /** No total while a picked leader has no recorded games, since it would look too low. */
  const total = (index: 0 | 1, key: TeamStatKey, at = turn()) =>
    stat(index, key, at).leaders < props.teams[index]!.leaderIds.length ? null : stat(index, key, at).total
  const known = () =>
    TEAM_STAT_TURNS.some(at => TEAM_STAT_KEYS.some(key => total(0, key, at) != null || total(1, key, at) != null))
  const thin = (index: 0 | 1, key: TeamStatKey) => total(index, key) != null && stat(index, key).games < MIN_GAMES
  return (
    <Show when={known()}>
      <div class="team-comp-bars">
        <Tabs
          ariaLabel={t('team_comp_turn_label')}
          class="team-comp-turns"
          options={TEAM_STAT_TURNS.map(value => ({
            value: String(value) as `${TeamStatTurn}`,
            label: t('pace_turn_short', { turn: value }),
            ariaLabel: t('team_comp_turn', { turn: value }),
          }))}
          value={() => String(turn()) as `${TeamStatTurn}`}
          onChange={value => setTurn(Number(value) as TeamStatTurn)}
        />
        <For each={TEAM_STAT_KEYS}>
          {key => (
            <div data-stat={key}>
              <SplitBar
                left={total(0, key)}
                right={total(1, key)}
                icon={STATS[key].icon}
                label={message(STATS[key].label)}
                format={value => formatStatistic(Math.round(value))}
                muted={thin(0, key) || thin(1, key)}
              />
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}
