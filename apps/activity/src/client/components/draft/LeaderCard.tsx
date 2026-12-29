import type { Leader } from '@civup/game'
import type { JSX } from '@solidjs/web'
import { createMemo, Show, untrack } from 'solid-js'
import { resolveAssetUrl } from '~/client/lib/asset-url'
import { cn } from '~/client/lib/css'
import {
  banSelections,
  canSendPickPreview,
  currentPickTargetSeatIndex,
  currentStep,
  draftStore,
  hasSubmitted,
  isLeaderFavorited,
  isMyTurn,
  isRandomSelected,
  isRedDeathDraft,
  selectedLeader,
  setDetailLeaderId,
  setIsRandomSelected,
  toggleBanSelection,
  toggleDetail,
  togglePickSelection,
} from '~/client/stores'
import { unavailableDraftCivIds } from './draftAvailability'

interface LeaderCardProps {
  /** Reuse the card for an explicit assignment without reading or changing a live draft. */
  selectionOnly?: boolean
  leader: Leader
  singleClickShowsDetail?: boolean
  selected?: boolean
  unavailable?: boolean
  onSelect?: (leader: Leader) => void
  /** Called while hovering to position the lightweight tooltip */
  onHoverMove?: (leader: Leader, x: number, y: number) => void
  /** Called when hover/focus leaves this card */
  onHoverLeave?: () => void
  /** Shared by the cards of one grid. */
  availability?: LeaderAvailability
}

type LeaderAvailability = ReturnType<typeof createLeaderAvailability>

/** The parts of a card's state that don't depend on its leader, so a grid can work them out once per update. */
export function createLeaderAvailability() {
  const banned = createMemo(() => {
    const state = draftStore.state
    return new Set(state ? [...state.bans, ...(state.blindPickBans ?? [])].map(ban => ban.civId) : [])
  })
  const unavailable = createMemo(() => unavailableDraftCivIds(draftStore.state))
  const canBan = createMemo(
    () => draftStore.state?.status === 'active' && currentStep()?.action === 'ban' && isMyTurn() && !hasSubmitted(),
  )
  const canPick = createMemo(() => {
    const state = draftStore.state
    const step = currentStep()
    if (state?.status !== 'active') return false
    if (step?.action === 'ban') return canSendPickPreview()
    if (step?.action !== 'pick' || step.reveal || step.civBlitz) return false
    const seat = currentPickTargetSeatIndex()
    if (seat == null) return canSendPickPreview()
    if (hasSubmitted() || state.picks.some(pick => pick.seatIndex === seat)) return false
    return !isRedDeathDraft() || isMyTurn()
  })
  return { banned, unavailable, canBan, canPick }
}

export interface LeaderListNeighborState {
  selectedAbove: boolean
  selectedBelow: boolean
  selectedLeft: boolean
  selectedRight: boolean
  hoveredAbove: boolean
  hoveredBelow: boolean
  hoveredLeft: boolean
  hoveredRight: boolean
}

const TRANSPARENT_SELECTION_SHADOW = [
  'inset 0 1.5px 0 0 transparent',
  'inset 0 -1.5px 0 0 transparent',
  'inset 1.5px 0 0 0 transparent',
  'inset -1.5px 0 0 0 transparent',
  '0 0 8px transparent',
].join(', ')

export function computeListItemBorderRadius(hasSelection: boolean, ns: LeaderListNeighborState | undefined): string {
  if (!hasSelection || !ns) return '0.375rem'

  const corner = (adjV: boolean, adjH: boolean, hovV: boolean, hovH: boolean) => {
    if (adjV || adjH) return '2px'
    if (hovV || hovH) return '4px'
    return '6px'
  }

  const tl = corner(ns.selectedAbove, ns.selectedLeft, ns.hoveredAbove, ns.hoveredLeft)
  const tr = corner(ns.selectedAbove, ns.selectedRight, ns.hoveredAbove, ns.hoveredRight)
  const br = corner(ns.selectedBelow, ns.selectedRight, ns.hoveredBelow, ns.hoveredRight)
  const bl = corner(ns.selectedBelow, ns.selectedLeft, ns.hoveredBelow, ns.hoveredLeft)

  return `${tl} ${tr} ${br} ${bl}`
}

export function computeListItemBoxShadow(
  hasSelection: boolean,
  colorScheme: 'accent' | 'danger',
  ns: LeaderListNeighborState | undefined,
): string {
  if (!hasSelection) return TRANSPARENT_SELECTION_SHADOW

  const border = colorScheme === 'accent' ? 'var(--accent)' : 'var(--danger)'
  const muted = colorScheme === 'accent' ? 'var(--accent-muted)' : 'var(--danger-muted)'

  return [
    ns?.selectedAbove ? `inset 0 1px 0 0 ${muted}` : `inset 0 1.5px 0 0 ${border}`,
    ns?.selectedBelow ? `inset 0 -1px 0 0 ${muted}` : `inset 0 -1.5px 0 0 ${border}`,
    ns?.selectedLeft ? `inset 1px 0 0 0 ${muted}` : `inset 1.5px 0 0 0 ${border}`,
    ns?.selectedRight ? `inset -1px 0 0 0 ${muted}` : `inset -1.5px 0 0 0 ${border}`,
    `0 0 8px ${muted}`,
  ].join(', ')
}

function useLeaderCardState(props: LeaderCardProps) {
  const availability = untrack(() => (props.selectionOnly ? null : (props.availability ?? createLeaderAvailability())))
  const state = () => draftStore.state
  const step = currentStep

  const isBanned = (): boolean => availability?.banned().has(props.leader.id) ?? false
  const isUnavailable = (): boolean =>
    props.unavailable === true || (availability?.unavailable().has(props.leader.id) ?? false)
  const isSelected = (): boolean =>
    props.selected === true || (!props.selectionOnly && selectedLeader() === props.leader.id)
  const isBanSelected = (): boolean => !props.selectionOnly && banSelections().includes(props.leader.id)
  const hasSelectionVisual = (): boolean => isSelected() || isBanSelected()
  const isFavorited = (): boolean => isLeaderFavorited(props.leader.id)

  const canToggleBanSelection = (): boolean => !isUnavailable() && (availability?.canBan() ?? false)
  const canTogglePickSelection = (): boolean => !isUnavailable() && (availability?.canPick() ?? false)

  const isInteractive = (): boolean => {
    return (props.onSelect != null && !isUnavailable()) || canToggleBanSelection() || canTogglePickSelection()
  }

  const handlePickSelection = () => {
    if (!canTogglePickSelection()) return
    if (isRandomSelected()) setIsRandomSelected(false)
    togglePickSelection(props.leader.id)
  }

  const handleSingleClick = () => {
    if (props.selectionOnly) {
      if (props.onSelect && !isUnavailable()) props.onSelect(props.leader)
      return
    }
    const s = step()
    const willDeselect = hasSelectionVisual()

    if (props.singleClickShowsDetail && !willDeselect) {
      setDetailLeaderId(props.leader.id)
    }

    if (props.onSelect && !isUnavailable()) {
      props.onSelect(props.leader)
      return
    }

    if (!isInteractive()) return

    if (isRandomSelected()) setIsRandomSelected(false)

    if (!s) return

    if (canToggleBanSelection()) {
      toggleBanSelection(props.leader.id, s.count)
    } else {
      handlePickSelection()
    }
  }

  const handleClick = () => {
    handleSingleClick()
  }

  const handleContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    if (props.selectionOnly) return
    props.onHoverLeave?.()
    toggleDetail(props.leader.id)
  }

  const handleHoverMove = (event: MouseEvent) => {
    props.onHoverMove?.(props.leader, event.clientX, event.clientY)
  }

  const handleHoverLeave = (event: MouseEvent) => {
    if (event.relatedTarget == null) return
    props.onHoverLeave?.()
  }

  return {
    isBanned,
    isUnavailable,
    isSelected,
    isBanSelected,
    hasSelectionVisual,
    isFavorited,
    isInteractive,
    handleClick,
    handleContextMenu,
    handleHoverMove,
    handleHoverLeave,
  }
}

function LeaderCornerBadge(props: { class?: string; children: JSX.Element }) {
  return (
    <span
      class={cn('absolute z-10 flex items-center justify-center rounded-full text-center leading-none', props.class)}
    >
      {props.children}
    </span>
  )
}

/** Icon-only leader card for the grid overlay */
export function LeaderCard(props: LeaderCardProps) {
  const {
    isBanned,
    isUnavailable,
    isSelected,
    isBanSelected,
    hasSelectionVisual,
    isFavorited,
    isInteractive,
    handleClick,
    handleContextMenu,
    handleHoverMove,
    handleHoverLeave,
  } = useLeaderCardState(props)

  return (
    <button
      type="button"
      aria-label={props.selectionOnly ? props.leader.name : undefined}
      aria-pressed={props.selectionOnly ? (isSelected() ? 'true' : 'false') : undefined}
      class={cn(
        'relative aspect-square p-0.5 group',
        'focus:outline-none',
        isBanned() && 'pointer-events-none',
        isInteractive() && 'cursor-pointer',
        !isInteractive() && !isUnavailable() && 'cursor-pointer',
      )}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onMouseEnter={handleHoverMove}
      onMouseMove={handleHoverMove}
      onMouseLeave={handleHoverLeave}
      disabled={isBanned() || (props.selectionOnly && isUnavailable())}
    >
      <Show when={isFavorited()}>
        <LeaderCornerBadge class="px-1 py-0.5 bg-bg-subtle min-w-4 shadow shadow-black/30 right-1 top-1">
          <span class="i-ph-star-fill text-[11px] text-accent" />
        </LeaderCornerBadge>
      </Show>

      {/* Circular visual container */}
      <div
        class={cn(
          'relative w-full h-full rounded-full overflow-hidden transition-all duration-150',
          'ring-2 ring-inset',

          !hasSelectionVisual() && 'ring-transparent',

          // Hover
          !hasSelectionVisual() && isInteractive() && 'group-hover:ring-white/30 group-hover:brightness-115',
          !hasSelectionVisual() && !isInteractive() && !isUnavailable() && 'group-hover:ring-white/15',

          // Selected pick
          isSelected() && 'ring-accent shadow-[0_0_10px_var(--accent-muted)]',
          isSelected() &&
            'group-hover:ring-accent group-hover:brightness-115 group-hover:shadow-[0_0_14px_var(--accent-muted)]',

          // Selected ban
          isBanSelected() && 'ring-danger shadow-[0_0_10px_var(--danger-muted)]',
          isBanSelected() &&
            'group-hover:ring-danger group-hover:brightness-115 group-hover:shadow-[0_0_14px_var(--danger-muted)]',
        )}
      >
        {/* Portrait */}
        <Show
          when={props.leader.portraitUrl}
          fallback={
            <div
              class={cn(
                'bg-bg-subtle flex h-full w-full items-center justify-center rounded-full',
                isUnavailable() && 'opacity-25',
              )}
            >
              <span class="text-lg text-accent/40 font-bold">{props.leader.name.slice(0, 1)}</span>
            </div>
          }
        >
          {url => (
            <img
              src={resolveAssetUrl(url()) ?? url()}
              alt={props.leader.name}
              class={cn('h-full w-full object-cover', isBanned() && 'grayscale', isUnavailable() && 'opacity-25')}
            />
          )}
        </Show>

        {/* Banned overlay */}
        <Show when={isBanned()}>
          <div class="rounded-full bg-danger/10 flex items-center inset-0 justify-center absolute">
            <span class="text-2xl text-danger font-bold">✕</span>
          </div>
        </Show>
      </div>
    </button>
  )
}

/** Compact list-row leader card for the list view */
export function LeaderListItem(props: LeaderCardProps & { neighborState?: LeaderListNeighborState }) {
  const {
    isBanned,
    isUnavailable,
    isSelected,
    isBanSelected,
    hasSelectionVisual,
    isFavorited,
    isInteractive,
    handleClick,
    handleContextMenu,
    handleHoverMove,
    handleHoverLeave,
  } = useLeaderCardState(props)

  return (
    <button
      type="button"
      aria-label={props.selectionOnly ? props.leader.name : undefined}
      aria-pressed={props.selectionOnly ? (isSelected() ? 'true' : 'false') : undefined}
      class={cn(
        'relative flex w-full items-center gap-2 px-1.5 py-1 text-left group min-w-0 transition-all duration-150',
        'focus:outline-none',
        isBanned() && 'pointer-events-none',
        (isInteractive() || !isUnavailable()) && 'cursor-pointer',

        !hasSelectionVisual() && isInteractive() && 'hover:bg-white/6',
        !hasSelectionVisual() && !isInteractive() && !isUnavailable() && 'hover:bg-white/4',

        isSelected() && 'bg-accent/8 hover:bg-accent/14',
        isBanSelected() && 'bg-danger/8 hover:bg-danger/14',
      )}
      style={{
        'border-radius': computeListItemBorderRadius(hasSelectionVisual(), props.neighborState),
        'box-shadow': computeListItemBoxShadow(
          hasSelectionVisual(),
          isSelected() ? 'accent' : 'danger',
          props.neighborState,
        ),
      }}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onMouseEnter={handleHoverMove}
      onMouseMove={handleHoverMove}
      onMouseLeave={handleHoverLeave}
      disabled={isBanned()}
    >
      <div class="shrink-0 h-7 w-7 relative">
        <Show when={isFavorited()}>
          <LeaderCornerBadge class="border border-border/60 bg-bg/92 h-4 w-4 shadow shadow-black/30 top-0 -right-1">
            <span class="i-ph-star-fill text-[8px] text-accent" />
          </LeaderCornerBadge>
        </Show>

        <div class="rounded-full h-full w-full relative overflow-hidden">
          <Show
            when={props.leader.portraitUrl}
            fallback={
              <div
                class={cn(
                  'bg-bg-subtle flex h-full w-full items-center justify-center rounded-full',
                  isUnavailable() && 'opacity-25',
                )}
              >
                <span class="text-xs text-accent/40 font-bold">{props.leader.name.slice(0, 1)}</span>
              </div>
            }
          >
            {url => (
              <img
                src={resolveAssetUrl(url()) ?? url()}
                alt={props.leader.name}
                class={cn('h-full w-full object-cover', isBanned() && 'grayscale', isUnavailable() && 'opacity-25')}
              />
            )}
          </Show>

          <Show when={isBanned()}>
            <div class="rounded-full bg-danger/10 flex items-center inset-0 justify-center absolute">
              <span class="text-sm text-danger font-bold">✕</span>
            </div>
          </Show>
        </div>
      </div>

      <span
        class={cn(
          'text-xs truncate min-w-0 flex-1 transition-colors',
          isUnavailable() && 'text-fg-subtle/40',
          isBanSelected() &&
            !isUnavailable() &&
            'text-danger group-hover:text-danger group-hover:drop-shadow-[0_0_4px_var(--danger)]',
          isSelected() &&
            !isUnavailable() &&
            'text-accent group-hover:text-accent group-hover:drop-shadow-[0_0_4px_var(--accent)]',
          !hasSelectionVisual() && !isUnavailable() && 'text-fg-muted group-hover:text-fg',
        )}
      >
        {props.leader.name}
      </span>
    </button>
  )
}
