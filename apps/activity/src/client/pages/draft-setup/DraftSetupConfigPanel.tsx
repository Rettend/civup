import type { RankRoleSetDetail } from './helpers'
import type { useDraftSetupState } from './useDraftSetupState'
import type { JSX } from '@solidjs/web'
import type { Accessor } from 'solid-js'
import type { RankedRoleOptionSnapshot } from '~/client/stores'
import { createMemo, For, Show } from 'solid-js'
import { hasBetaLeaderData, inferGameMode, MAX_BAN_COUNT, normalizeAvailableLeaderDataVersion } from '@civup/game'
import { t } from '~/client/client/i18n'
import { Dropdown } from '~/client/components/ui/Dropdown'
import { Switch } from '~/client/components/ui/Switch'
import { Tabs } from '~/client/components/ui/Tabs'
import { TextInput } from '~/client/components/ui/TextInput'
import { cn } from '~/client/lib/css'
import { buildRolePillStyle, MAX_TIMER_MINUTES } from './helpers'
import { RankRoleIcon } from './RankRoleIcon'

type DraftSetupConfigState = ReturnType<typeof useDraftSetupState>['config']
type ConfigRowMode = 'editable' | 'readonly'
interface RoleDropdownOption {
  value: string
  label: string
  disabled?: boolean
  render?: () => JSX.Element
}
interface ConfigRowHelpers {
  buildRoleDropdownOptions: (clearLabel: string) => RoleDropdownOption[]
}
interface ConfigRowDefinition {
  key: string
  /** The workspace puts these two rows on one line while both are shown. */
  pairedWith?: string
  when: (state: DraftSetupConfigState) => boolean
  renderEditable?: (state: DraftSetupConfigState, helpers: ConfigRowHelpers) => JSX.Element
  renderReadonly?: (state: DraftSetupConfigState) => JSX.Element
}

const BAN_OPTIONS = Array.from({ length: MAX_BAN_COUNT + 1 }, (_, count) => ({
  label: String(count),
  value: String(count),
}))

const CONFIG_ROWS: ConfigRowDefinition[] = [
  {
    key: 'banMode',
    when: state =>
      state.isLobbyMode() &&
      !hiddenDraftSelected(state) &&
      !state.derived.isTournamentLobby() &&
      !state.derived.isCivBlitz() &&
      state.derived.optimisticDraftConfig().banCount > 0 &&
      state.derived.supportsBlindBans(),
    renderEditable: state => (
      <ModeTabsRow
        label={t('draft_setup_ban')}
        value={() => (state.derived.optimisticDraftConfig().blindBans ? 'blind' : 'draft')}
        disabled={() => state.controlsDisabled()}
        onChange={value => void state.actions.changeBlindBans(value === 'blind')}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_ban')}
        value={state.derived.formattedBlindBans()}
        valueClass="draft-setup-config-draft-mode text-accent"
      />
    ),
  },
  {
    key: 'pickMode',
    when: state =>
      state.isLobbyMode() &&
      !hiddenDraftSelected(state) &&
      !state.derived.isTournamentLobby() &&
      !state.derived.isCivBlitz() &&
      state.derived.supportsBlindPicks(),
    renderEditable: state => (
      <ModeTabsRow
        label={t('draft_setup_pick')}
        value={() => (state.derived.optimisticDraftConfig().blindPicks ? 'blind' : 'draft')}
        disabled={() => state.controlsDisabled()}
        onChange={value => void state.actions.changeBlindPicks(value === 'blind')}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_pick')}
        value={state.derived.formattedBlindPicks()}
        valueClass="draft-setup-config-draft-mode text-accent"
      />
    ),
  },
  {
    key: 'mapVote',
    pairedWith: 'leaderDataVersion',
    when: state => state.isLobbyMode() && !state.derived.isTournamentLobby() && state.derived.supportsMapVote(),
    renderEditable: state => (
      <SwitchRow
        label={t('draft_setup_map_vote')}
        active={() => state.derived.optimisticDraftConfig().mapVoteEnabled}
        disabled={() => state.controlsDisabled()}
        onChange={checked => void state.actions.changeMapVoteEnabled(checked)}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_map_vote')}
        value={state.derived.formattedMapVote()}
        valueClass={state.derived.draftConfig().mapVoteEnabled ? 'text-accent' : undefined}
      />
    ),
  },
  {
    key: 'leaderDataVersion',
    pairedWith: 'mapVote',
    when: state =>
      state.isLobbyMode() && !state.derived.isRedDeath() && !state.derived.isCivBlitz() && hasBetaLeaderData,
    renderEditable: state => (
      <SwitchRow
        label={t('draft_setup_bbg_beta')}
        active={() =>
          normalizeAvailableLeaderDataVersion(state.derived.optimisticDraftConfig().leaderDataVersion) === 'beta'
        }
        disabled={() => state.controlsDisabled()}
        onChange={checked => void state.actions.changeLeaderDataVersion(checked)}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_bbg')}
        value={state.derived.formattedBbgVersion()}
        valueClass={
          normalizeAvailableLeaderDataVersion(state.derived.draftConfig().leaderDataVersion) === 'beta'
            ? 'text-accent'
            : undefined
        }
      />
    ),
  },
  {
    key: 'civBlitzExcludeBbgExpanded',
    when: state => state.isLobbyMode() && !state.derived.isTournamentLobby() && state.derived.isCivBlitz(),
    renderEditable: state => (
      <SwitchRow
        label={t('draft_setup_bbg_expanded')}
        active={() => !state.derived.effectiveCivBlitzExcludeBbgExpanded()}
        disabled={() => state.controlsDisabled()}
        onChange={checked => void state.actions.changeCivBlitzExcludeBbgExpanded(!checked)}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_bbg_expanded')}
        value={state.derived.formattedCivBlitzBbgExpanded()}
        valueClass={!state.derived.draftConfig().civBlitzExcludeBbgExpanded ? 'text-accent' : undefined}
      />
    ),
  },
  {
    key: 'simultaneousPick',
    when: state =>
      state.isLobbyMode() &&
      !hiddenDraftSelected(state) &&
      !state.derived.isTournamentLobby() &&
      state.lobbyMode() === 'ffa' &&
      !state.derived.isRedDeath() &&
      !state.derived.isCivBlitz() &&
      !state.derived.optimisticDraftConfig().blindPicks,
    renderEditable: state => (
      <SwitchRow
        label={t('draft_setup_simultaneous_pick')}
        active={() => state.derived.optimisticDraftConfig().simultaneousPick}
        disabled={() => state.controlsDisabled()}
        onChange={checked => void state.actions.changeSimultaneousPick(checked)}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_simultaneous_pick')}
        value={state.derived.formattedSimultaneousPick()}
        valueClass={state.derived.draftConfig().simultaneousPick ? 'text-accent' : undefined}
      />
    ),
  },
  {
    key: 'permanentAlly',
    when: state =>
      state.isLobbyMode() &&
      !state.derived.isTournamentLobby() &&
      state.lobbyMode() === 'ffa' &&
      !state.derived.isRedDeath() &&
      !state.derived.isCivBlitz(),
    renderEditable: state => (
      <SwitchRow
        label={t('draft_setup_permanent_ally')}
        active={() => state.derived.optimisticDraftConfig().permanentAlly}
        disabled={() => state.controlsDisabled()}
        onChange={checked => void state.actions.changePermanentAlly(checked)}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_permanent_ally')}
        value={state.derived.formattedPermanentAlly()}
        valueClass={state.derived.draftConfig().permanentAlly ? 'text-accent' : undefined}
      />
    ),
  },
  {
    key: 'gameMode',
    when: state => state.isLobbyMode() && !state.derived.isTournamentLobby(),
    renderEditable: state => (
      <Dropdown
        label={t('draft_setup_game_mode')}
        value={state.derived.selectedLobbyMode()}
        disabled={state.controlsDisabled()}
        options={state.options.lobbyModes()}
        onChange={value => void state.actions.changeLobbyMode(inferGameMode(value))}
      />
    ),
  },
  {
    key: 'rankBounds',
    when: state =>
      state.isLobbyMode() &&
      !state.derived.isTournamentLobby() &&
      !state.derived.isUnranked() &&
      (state.options.rankedRoles().length > 0 ||
        state.fields.minRoleValue() !== '' ||
        state.fields.maxRoleValue() !== ''),
    renderEditable: (state, helpers) => (
      <div class="civup-field">
        <span class="civup-field-label">{t('draft_setup_rank_range')}</span>
        <div class="gap-2 grid grid-cols-1 sm:grid-cols-2">
          <Dropdown
            ariaLabel={t('draft_setup_min_matchmaking_rank')}
            value={state.fields.minRoleValue()}
            disabled={state.controlsDisabled()}
            options={helpers.buildRoleDropdownOptions(t('draft_setup_anyone'))}
            onChange={value => void state.actions.changeMinRole(value)}
          />
          <Dropdown
            ariaLabel={t('draft_setup_max_matchmaking_rank')}
            value={state.fields.maxRoleValue()}
            disabled={state.controlsDisabled()}
            options={helpers.buildRoleDropdownOptions(t('draft_setup_anyone'))}
            onChange={value => void state.actions.changeMaxRole(value)}
          />
        </div>
      </div>
    ),
    renderReadonly: state => (
      <>
        <ReadonlyTimerRow label={t('draft_setup_min_rank')} value={state.derived.formattedLobbyMinRole()} />
        <ReadonlyTimerRow label={t('draft_setup_max_rank')} value={state.derived.formattedLobbyMaxRole()} />
      </>
    ),
  },
  {
    key: 'leaderPool',
    pairedWith: 'banCount',
    when: state => state.isLobbyMode() && !hiddenDraftSelected(state) && !state.derived.isTournamentLobby(),
    renderEditable: state => (
      <TextInput
        type="number"
        disabled={state.controlsDisabled()}
        label={state.derived.poolInputLabel()}
        ariaLabel={state.derived.poolInputLabel()}
        min={String(state.derived.leaderPoolMinimum())}
        max={() => String(state.derived.leaderPoolMaximum())}
        step="1"
        value={state.fields.leaderPoolInput()}
        placeholder={state.derived.leaderPoolPlaceholder()}
        onFocus={() => state.actions.setEditingField('leaderPool')}
        onClamp={() => state.actions.clampField('leaderPool')}
        onInput={event => state.actions.inputLeaderPool(event.currentTarget.value)}
        onBlur={() => void state.actions.saveOnBlur('leaderPool')}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow label={state.derived.poolInputLabel()} value={state.derived.formattedLeaderPool()} />
    ),
  },
  {
    key: 'banCount',
    pairedWith: 'leaderPool',
    when: state =>
      state.isLobbyMode() &&
      !hiddenDraftSelected(state) &&
      !state.derived.isTournamentLobby() &&
      !state.derived.isRedDeath() &&
      !state.derived.isCivBlitz(),
    renderEditable: state => (
      <Dropdown
        label={t('bans')}
        value={String(state.derived.optimisticDraftConfig().banCount)}
        options={BAN_OPTIONS}
        disabled={state.controlsDisabled()}
        onChange={value => void state.actions.changeBanCount(Number(value))}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow label={t('bans')} value={String(state.derived.draftConfig().banCount)} />
    ),
  },
  {
    key: 'banTimer',
    pairedWith: 'pickTimer',
    when: state =>
      !hiddenDraftSelected(state) &&
      !state.derived.isRedDeath() &&
      !state.derived.isCivBlitz() &&
      state.derived.optimisticDraftConfig().banCount > 0,
    renderEditable: state => (
      <TextInput
        type="number"
        disabled={state.controlsDisabled()}
        label={t('draft_setup_ban_timer_minutes')}
        ariaLabel={t('draft_setup_ban_timer_minutes')}
        min="0"
        max={String(MAX_TIMER_MINUTES)}
        step={state.derived.timerInputStep(state.fields.banMinutes())}
        roundOnBlur={false}
        value={state.fields.banMinutes()}
        placeholder={state.derived.banTimerPlaceholder()}
        onFocus={() => state.actions.setEditingField('ban')}
        onClamp={() => state.actions.clampField('ban')}
        onInput={event => state.actions.inputBanMinutes(event.currentTarget.value)}
        onBlur={() => void state.actions.saveOnBlur('ban')}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow label={t('draft_setup_ban_timer')} value={state.derived.formattedBanTimer()} />
    ),
  },
  {
    key: 'pickTimer',
    pairedWith: 'banTimer',
    when: state => !hiddenDraftSelected(state),
    renderEditable: state => (
      <TextInput
        type="number"
        disabled={state.controlsDisabled()}
        label={t('draft_setup_pick_timer_minutes')}
        ariaLabel={t('draft_setup_pick_timer_minutes')}
        min="0"
        max={String(MAX_TIMER_MINUTES)}
        step={state.derived.timerInputStep(state.fields.pickMinutes())}
        roundOnBlur={false}
        value={state.fields.pickMinutes()}
        placeholder={state.derived.pickTimerPlaceholder()}
        onFocus={() => state.actions.setEditingField('pick')}
        onClamp={() => state.actions.clampField('pick')}
        onInput={event => state.actions.inputPickMinutes(event.currentTarget.value)}
        onBlur={() => void state.actions.saveOnBlur('pick')}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow label={t('draft_setup_pick_timer')} value={state.derived.formattedPickTimer()} />
    ),
  },
  {
    key: 'randomDraft',
    pairedWith: 'hiddenDraft',
    when: state =>
      state.isLobbyMode() &&
      !hiddenDraftSelected(state) &&
      !state.derived.isTournamentLobby() &&
      !state.derived.isCivBlitz(),
    renderEditable: state => (
      <SwitchRow
        label={t('draft_setup_random_draft')}
        active={() => state.derived.optimisticDraftConfig().randomDraft}
        disabled={() => state.controlsDisabled()}
        onChange={checked => void state.actions.changeRandomDraft(checked)}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_random_draft')}
        value={state.derived.formattedRandomDraft()}
        valueClass={state.derived.draftConfig().randomDraft ? 'text-accent' : undefined}
      />
    ),
  },
  {
    key: 'hiddenDraft',
    pairedWith: 'randomDraft',
    when: state => state.isLobbyMode() && !state.derived.isTournamentLobby() && !state.derived.isCivBlitz(),
    renderEditable: state => (
      <SwitchRow
        label={t('draft_setup_hidden_draft')}
        active={() => state.derived.optimisticDraftConfig().hiddenDraft}
        disabled={() => state.controlsDisabled()}
        onChange={checked => void state.actions.changeHiddenDraft(checked)}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={t('draft_setup_hidden_draft')}
        value={state.derived.formattedHiddenDraft()}
        valueClass={state.derived.draftConfig().hiddenDraft ? 'text-accent' : undefined}
      />
    ),
  },
  {
    key: 'duplicateFactions',
    when: state => state.isLobbyMode() && !state.derived.isTournamentLobby() && !state.derived.isCivBlitz(),
    renderEditable: state => (
      <SwitchRow
        label={state.derived.duplicateOptionLabel()}
        active={() => state.derived.optimisticDuplicateFactions()}
        disabled={() => state.controlsDisabled() || state.derived.duplicateFactionsLocked()}
        onChange={checked => void state.actions.changeDuplicateFactions(checked)}
      />
    ),
    renderReadonly: state => (
      <ReadonlyTimerRow
        label={state.derived.duplicateOptionLabel()}
        value={state.derived.formattedDuplicateFactions()}
        valueClass={state.derived.draftDuplicateFactions() ? 'text-accent' : undefined}
      />
    ),
  },
  {
    key: 'civBlitz',
    pairedWith: 'redDeath',
    when: state => state.isLobbyMode() && !state.derived.isTournamentLobby(),
    renderEditable: state => (
      <div class="mt-1 pt-3 border-t border-border-subtle">
        <SwitchRow
          label={t('draft_setup_civ_blitz')}
          active={() => state.derived.optimisticDraftConfig().civBlitz}
          activeClass="text-cyan-300"
          tone="cyan"
          disabled={() => state.controlsDisabled()}
          onChange={checked => void state.actions.changeCivBlitz(checked)}
        />
      </div>
    ),
  },
  {
    key: 'redDeath',
    pairedWith: 'civBlitz',
    when: state => state.isLobbyMode() && !state.derived.isTournamentLobby(),
    renderEditable: state => (
      <SwitchRow
        label={t('draft_setup_red_death')}
        active={() => state.derived.optimisticDraftConfig().redDeath}
        activeClass="text-[#f97316]"
        tone="orange"
        disabled={() => state.controlsDisabled() || !state.derived.canToggleRedDeath()}
        onChange={checked => void state.actions.changeRedDeath(checked)}
      />
    ),
  },
]

function hiddenDraftSelected(state: DraftSetupConfigState): boolean {
  return state.derived.optimisticDraftConfig().hiddenDraft
}

export function DraftSetupConfigPanel(props: {
  state: DraftSetupConfigState
  presentation?: 'workspace' | 'activity'
}) {
  const state = () => props.state
  const buildRoleDropdownOptions = (clearLabel: string) => [
    {
      value: '',
      label: clearLabel,
      render: () => (
        <span class="flex gap-2 items-center">
          <RankRoleIcon tier={null} color={null} />
          {clearLabel}
        </span>
      ),
    },
    ...state()
      .options.rankedRoles()
      .map((option: RankedRoleOptionSnapshot) => ({
        value: option.tier,
        label: option.label,
        render: () => (
          <span class="flex gap-2 items-center">
            <RankRoleIcon tier={option.tier} color={option.color} />
            {option.label}
          </span>
        ),
      })),
  ]

  return (
    <div class="draft-setup-config p-3 rounded-lg bg-bg-subtle flex flex-col gap-2 min-w-0 sm:p-4 sm:gap-3 lg:min-h-0 lg:overflow-hidden lg:h-full">
      <div class="text-xs text-fg-subtle tracking-widest font-bold flex uppercase items-center justify-between">
        <span>{props.presentation === 'workspace' ? t('lobby_draft_rules') : t('draft_setup_config')}</span>
        <span class="flex h-4 w-4 items-center justify-center">
          <Show when={state().pending.spinner()}>
            <span class="i-gg:spinner text-sm text-accent animate-spin" />
          </Show>
        </span>
      </div>

      <div class="draft-setup-config-fields flex flex-col gap-2 sm:gap-3 lg:flex-1 lg:min-h-0 lg:overflow-y-auto">
        <ConfigRows
          state={state()}
          mode={state().isHost() ? 'editable' : 'readonly'}
          workspace={props.presentation === 'workspace'}
          buildRoleDropdownOptions={buildRoleDropdownOptions}
        />
      </div>

      <div class="shrink-0 lg:min-h-5 max-lg:empty:hidden">
        <Show when={state().message.text()}>
          <div class="text-xs text-fg flex gap-1.5 items-center">
            <span
              class={cn(
                'text-base shrink-0 self-center',
                state().message.tone() === 'error'
                  ? 'i-ph-x-bold text-danger'
                  : state().message.tone() === 'warning'
                    ? 'i-ph-warning-bold text-amber-400'
                    : 'i-ph-check-bold text-accent',
              )}
            />
            <Show
              when={state().message.tone() === 'info' && state().message.rankRoleSetDetail()}
              fallback={<span class="leading-relaxed">{state().message.text()}</span>}
            >
              <RankRoleSetNotice detail={state().message.rankRoleSetDetail()!} />
            </Show>
          </div>
        </Show>
      </div>
    </div>
  )
}

function ConfigRows(props: {
  state: DraftSetupConfigState
  mode: ConfigRowMode
  workspace: boolean
  buildRoleDropdownOptions: ConfigRowHelpers['buildRoleDropdownOptions']
}) {
  const state = () => props.state
  const helpers = (): ConfigRowHelpers => ({ buildRoleDropdownOptions: props.buildRoleDropdownOptions })
  const canRenderRow = (row: ConfigRowDefinition) =>
    row.when(state()) && (props.mode === 'editable' ? row.renderEditable != null : row.renderReadonly != null)
  const isPaired = (row: ConfigRowDefinition) =>
    CONFIG_ROWS.some(other => other.key === row.pairedWith && canRenderRow(other))
  const renderRow = (row: ConfigRowDefinition) =>
    props.mode === 'editable' ? row.renderEditable?.(state(), helpers()) : row.renderReadonly?.(state())

  return (
    <div class="draft-setup-config-rows flex flex-col gap-2" data-mode={props.mode}>
      <Show when={state().isLobbyMode()}>
        <Show
          when={props.mode === 'editable'}
          fallback={<ReadonlyLobbyAccessRow closed={state().derived.draftConfig().closed} />}
        >
          <EditableLobbyAccessRow state={state()} />
        </Show>
        <Show
          when={props.mode === 'editable'}
          fallback={
            <ReadonlyTimerRow
              label={t('draft_setup_voice_channels')}
              value={state().derived.draftConfig().matchVoice ? t('draft_setup_on') : t('draft_setup_off')}
              valueClass={state().derived.draftConfig().matchVoice ? 'text-accent' : undefined}
            />
          }
        >
          <SwitchRow
            label={t('draft_setup_voice_channels')}
            active={() => state().derived.optimisticMatchVoice()}
            disabled={() => state().controlsDisabled()}
            onChange={checked => void state().actions.changeMatchVoice(checked)}
          />
        </Show>
        <Show when={state().derived.showsRankedChoice()}>
          <Show
            when={
              props.mode === 'editable' && (state().derived.rankedAvailable() || state().derived.draftConfig().ranked)
            }
            fallback={<ReadonlyRankedRow ranked={state().derived.draftConfig().ranked} />}
          >
            <EditableRankedRow state={state()} />
          </Show>
        </Show>
      </Show>
      <For each={CONFIG_ROWS}>
        {row => (
          <Show when={canRenderRow(row)}>
            <Show when={props.workspace} fallback={renderRow(row)}>
              <div class="draft-setup-config-row" data-row={row.key} data-paired={isPaired(row) ? '' : undefined}>
                {renderRow(row)}
              </div>
            </Show>
          </Show>
        )}
      </For>
    </div>
  )
}

function ModeTabsRow(props: {
  label: string
  value: Accessor<'blind' | 'draft'>
  disabled: Accessor<boolean>
  onChange: (value: 'blind' | 'draft') => void
}) {
  const value = createMemo(() => props.value())
  const disabled = createMemo(() => props.disabled())
  const options = createMemo(() => [
    {
      value: 'blind' as const,
      label: t('draft_setup_blind'),
      ariaLabel: t('draft_setup_blind_option', { label: props.label }),
    },
    { value: 'draft' as const, label: t('draft'), ariaLabel: t('draft_setup_draft_option', { label: props.label }) },
  ])

  return (
    <div class="flex gap-3 items-center justify-between">
      <span class="draft-setup-config-label text-fg-muted">{props.label}</span>
      <Tabs options={options()} value={value} disabled={disabled} onChange={props.onChange} />
    </div>
  )
}

function SwitchRow(props: {
  label: string
  active: Accessor<boolean>
  disabled: Accessor<boolean>
  tone?: 'orange' | 'cyan'
  activeClass?: string
  onChange: (checked: boolean) => void
}) {
  const active = createMemo(() => props.active())
  const disabled = createMemo(() => props.disabled())

  return (
    <div class="flex gap-3 items-center justify-between">
      <span class={cn('draft-setup-config-label', active() ? (props.activeClass ?? 'text-accent') : 'text-fg-muted')}>
        {props.label}
      </span>
      <Switch
        ariaLabel={props.label}
        checked={active}
        disabled={disabled}
        class="w-auto"
        tone={props.tone}
        onChange={props.onChange}
      />
    </div>
  )
}

function EditableLobbyAccessRow(props: { state: DraftSetupConfigState }) {
  const state = () => props.state
  const isOpen = () => !state().derived.optimisticLobbyClosed()
  const label = () => (isOpen() ? t('draft_setup_lobby_open') : t('draft_setup_lobby_closed'))

  return (
    <div class="flex gap-3 items-center justify-between">
      <span class={cn('draft-setup-config-label', isOpen() ? 'text-note' : 'text-[#a78bfa]')}>{label()}</span>
      <Switch
        ariaLabel={label}
        checked={isOpen}
        disabled={() => state().controlsDisabled()}
        class="w-auto"
        tone="note"
        inactiveTone="purple"
        onChange={checked => void state().actions.changeLobbyOpen(checked)}
      />
    </div>
  )
}

function EditableRankedRow(props: { state: DraftSetupConfigState }) {
  const state = () => props.state
  const value = () => (state().derived.optimisticRanked() ? 'ranked' : 'unranked')
  const options = createMemo(() => [
    { value: 'ranked' as const, label: t('ranked') },
    { value: 'unranked' as const, label: t('normal') },
  ])

  return (
    <Tabs
      ariaLabel={t('match_type')}
      options={options()}
      value={value}
      disabled={() => state().controlsDisabled()}
      class="w-full"
      onChange={next => {
        if (next === 'ranked' && !state().derived.rankedAvailable()) return
        void state().actions.changeRanked(next === 'ranked')
      }}
    />
  )
}

function ReadonlyRankedRow(props: { ranked: boolean }) {
  return (
    <div class="text-sm px-3 py-2 rounded-md bg-bg/35 flex items-center">
      <span class={cn('font-medium', props.ranked ? 'text-accent' : 'text-fg-muted')}>
        {props.ranked ? t('ranked') : t('normal')}
      </span>
    </div>
  )
}

function ReadonlyLobbyAccessRow(props: { closed: boolean }) {
  return (
    <div class="text-sm px-3 py-2 rounded-md bg-bg/35 flex items-center">
      <span class={cn('font-medium', props.closed ? 'text-[#a78bfa]' : 'text-note')}>
        {props.closed ? t('draft_setup_lobby_closed') : t('draft_setup_lobby_open')}
      </span>
    </div>
  )
}

function ReadonlyTimerRow(props: { label: string; value: string; valueClass?: string }) {
  return (
    <div class="text-sm px-3 py-2 rounded-md bg-bg/35 flex items-center justify-between max-sm:gap-2">
      <span class="text-fg-muted">{props.label}</span>
      <span class={cn('text-fg font-medium max-sm:text-right max-sm:[overflow-wrap:anywhere]', props.valueClass)}>
        {props.value}
      </span>
    </div>
  )
}

function RankRoleSetNotice(props: { detail: RankRoleSetDetail }) {
  return (
    <span class="leading-relaxed">
      {t('draft_setup_rank_set_prefix', { bound: props.detail.boundLabel })}{' '}
      <span
        class="font-semibold px-1.5 py-0.5 border rounded-sm inline-flex items-center"
        style={buildRolePillStyle(props.detail.roleColor)}
      >
        {props.detail.roleLabel}
      </span>
    </span>
  )
}
