import type { LobbyBalanceTeamSummary, PlayerRow } from './helpers'
import type { useDraftSetupState } from './useDraftSetupState'
import type { ModCheckReport } from '@civup/game'
import type { ScoutingView } from '~/client/client/scouting'
import type { LobbyArrangeStrategy, RankedRoleOptionSnapshot } from '~/client/stores'
import { Portal } from '@solidjs/web'
import { createEffect, createMemo, createSignal, For, Match, onFlush, onSettled, Show, Switch } from 'solid-js'
import { competitiveTierNumber } from '@civup/game'
import {
  formatPublicRankRating,
  LEADERBOARD_MIN_GAMES,
  PUBLIC_RANK_REQUIREMENTS,
  PUBLIC_RATING_START,
  rankDivisionSuffix,
} from '@civup/rating'
import { t } from '~/client/client/i18n'
import { A } from '~/client/client/Link'
import { animateWithMotion } from '~/client/client/preferences'
import { scoutingView, useScouting } from '~/client/client/scouting'
import { formatPercent, formatStatistic } from '~/client/client/StatisticsChart'
import { VoiceSpeakingIdentity } from '~/client/client/VoiceSpeakingIdentity'
import { ModCheckMark } from '~/client/components/mod-check/ModCheck'
import { tagBadge } from '~/client/components/stats/badges'
import { FormSquares, RecordText, Skeleton } from '~/client/components/stats/Figures'
import { leaderInfo, winRate } from '~/client/components/stats/format'
import { HoverPopover } from '~/client/components/stats/HoverPopover'
import { LeaderPortrait, profileHref } from '~/client/components/stats/Identity'
import { RankEmblem } from '~/client/components/stats/Rank'
import { ScoutingRank } from '~/client/components/stats/Scouting'
import { bodyZoom } from '~/client/components/ui/floating-position'
import { IconButton } from '~/client/components/ui/IconButton'
import { cn } from '~/client/lib/css'
import { rankedRoleColor } from '~/client/lib/ranked-role-color'
import { buildRolePillStyle } from './helpers'

type DraftSetupPlayersPanelState = ReturnType<typeof useDraftSetupState>['players']

interface PlayerFlipApi {
  register: (playerId: string, element: HTMLElement) => void
  unregister: (playerId: string, element: HTMLElement) => void
}

const FLIP_EASING = 'cubic-bezier(0.18, 0.88, 0.22, 1)'
const FLIP_DURATION_MS = 1400
const ARRANGE_OVERLAY_LEAD_MS = 360
const ARRANGE_OVERLAY_TAIL_MS = 180
const ARRANGE_OVERLAY_VISIBLE_MS = ARRANGE_OVERLAY_LEAD_MS + FLIP_DURATION_MS + ARRANGE_OVERLAY_TAIL_MS
const PLAYER_POPOVER_MIN_WIDTH = 288
const PLAYER_POPOVER_HEIGHT_ESTIMATE = 160
const PLAYER_POPOVER_GAP = 8
const PLAYER_POPOVER_VIEWPORT_PADDING = 8

function createSeatPreview(seat: HTMLElement, x: number, y: number, touch: boolean) {
  const box = seat.getBoundingClientRect()
  const zoom = bodyZoom()
  const preview = document.createElement('div')
  preview.className = 'draft-setup-drag-preview'
  if (seat.closest('.draft-setup-workspace')) preview.classList.add('draft-setup-workspace')
  preview.inert = true
  preview.setAttribute('aria-hidden', 'true')
  preview.style.width = `${box.width / zoom}px`
  const chip = seat.cloneNode(true) as HTMLElement
  chip.removeAttribute('data-slot')
  chip.querySelectorAll('[id]').forEach(element => element.removeAttribute('id'))
  chip.style.height = `${box.height / zoom}px`
  preview.appendChild(chip)
  document.body.appendChild(preview)
  const offsetX = x - box.left
  const offsetY = y - box.top + (touch ? 28 : 6)
  return {
    move(event: PointerEvent) {
      preview.style.transform = `translate3d(${(event.clientX - offsetX) / zoom}px, ${(event.clientY - offsetY) / zoom}px, 0)`
    },
    remove: () => preview.remove(),
  }
}

export function DraftSetupPlayersPanel(props: {
  state: DraftSetupPlayersPanelState
  presentation?: 'workspace' | 'activity'
}) {
  const state = () => props.state

  const elementsByPlayer = new Map<string, HTMLElement>()
  const prevRectByPlayer = new Map<string, DOMRect>()
  const [arrangeOverlayActive, setArrangeOverlayActive] = createSignal(false)
  const [arrangeOverlayStrategy, setArrangeOverlayStrategy] = createSignal<LobbyArrangeStrategy | null>(null)
  const [openPlayerId, setOpenPlayerId] = createSignal<string | null>(null)
  const [playerPopoverPosition, setPlayerPopoverPosition] = createSignal<{ left: number; top: number } | null>(null)
  let arrangeOverlayTimeout: ReturnType<typeof setTimeout> | null = null
  let playerPopoverRef: HTMLDivElement | undefined
  let playerPopoverAnchor: HTMLElement | undefined
  let armedArrangeKey: string | null = null
  let lastSeenArrangeKey: string | null = null
  let hasInitializedArrangeKey = false
  let lastRenderSignature: string | null = null

  const allRows = () =>
    state().isTeamMode()
      ? state()
          .teamIndices()
          .flatMap(team => state().teamRows(team))
      : state().ffaColumns().flat()
  const pendingArrangeStrategy = () => state().pendingArrangeStrategy?.() ?? null
  const overlayActive = () => arrangeOverlayActive() || pendingArrangeStrategy() != null
  const overlayStrategy = () => pendingArrangeStrategy() ?? arrangeOverlayStrategy()
  const selectedPlayerRows = createMemo(() => {
    const row = findPlayerRow(state(), openPlayerId())
    return row ? [row] : []
  })
  const playerPopoverStyle = () => {
    const position = playerPopoverPosition()
    if (!position) return undefined
    return {
      left: `calc(${position.left}px / var(--civup-ui-scale, 1))`,
      top: `calc(${position.top}px / var(--civup-ui-scale, 1))`,
    }
  }

  const flip: PlayerFlipApi = {
    register: (playerId, element) => {
      elementsByPlayer.set(playerId, element)
    },
    unregister: (playerId, element) => {
      if (elementsByPlayer.get(playerId) === element) elementsByPlayer.delete(playerId)
    },
  }

  const closePlayerPopover = () => {
    setOpenPlayerId(null)
    setPlayerPopoverPosition(null)
    playerPopoverAnchor = undefined
  }

  // Embedded clients can divert native HTML drag events to the host before a seat receives them.
  let drag: {
    pointerId: number
    playerId: string
    seat: HTMLElement
    x: number
    y: number
    preview?: ReturnType<typeof createSeatPreview>
  } | null = null
  let suppressClick = false
  const seatAt = (panel: HTMLElement, element: Element | null) => {
    const seat = element?.closest<HTMLElement>('[data-slot]')
    return seat && panel.contains(seat) ? allRows().find(row => row.slot === Number(seat.dataset.slot)) : null
  }
  const cancelDrag = () => {
    if (!drag) return
    drag.preview?.remove()
    drag = null
    state().actions.dragEnter(null)
  }
  const moveDrag = (panel: HTMLElement, event: PointerEvent, drop = false) => {
    if (!drag || drag.pointerId !== event.pointerId) return
    const { playerId, x, y } = drag
    if (!drag.preview) {
      if (Math.hypot(event.clientX - x, event.clientY - y) < 5) {
        if (drop) cancelDrag()
        return
      }
      closePlayerPopover()
      if (!drop) drag.preview = createSeatPreview(drag.seat, x, y, event.pointerType === 'touch')
    }
    drag.preview?.move(event)
    const source = allRows().find(row => row.playerId === playerId)
    const target = seatAt(panel, document.elementFromPoint(event.clientX, event.clientY))
    const allowed =
      source &&
      target &&
      target.slot !== source.slot &&
      state().permissions.canDragRow(source) &&
      state().permissions.canDropOnRow(target, playerId)
    if (drop) {
      suppressClick = true
      drag.preview?.remove()
      drag = null
      onFlush(() => state().actions.dragEnter(null))
      if (allowed) void state().actions.drop(target.slot, playerId)
    } else {
      state().actions.dragEnter(allowed ? target.slot : null)
    }
  }

  const updatePlayerPopoverPosition = (anchor = playerPopoverAnchor) => {
    if (typeof window === 'undefined' || !anchor?.isConnected || playerPopoverAnchor !== anchor) return
    const rect = anchor.getBoundingClientRect()
    const bounds = playerPopoverRef?.getBoundingClientRect()
    const popoverWidth = bounds?.width || PLAYER_POPOVER_MIN_WIDTH
    const popoverHeight = bounds?.height || PLAYER_POPOVER_HEIGHT_ESTIMATE
    const maxLeft = Math.max(
      PLAYER_POPOVER_VIEWPORT_PADDING,
      window.innerWidth - popoverWidth - PLAYER_POPOVER_VIEWPORT_PADDING,
    )
    const left = Math.min(Math.max(PLAYER_POPOVER_VIEWPORT_PADDING, rect.left), maxLeft)
    const belowTop = rect.bottom + PLAYER_POPOVER_GAP
    const aboveTop = rect.top - popoverHeight - PLAYER_POPOVER_GAP
    const top =
      belowTop + popoverHeight <= window.innerHeight - PLAYER_POPOVER_VIEWPORT_PADDING
        ? belowTop
        : Math.max(PLAYER_POPOVER_VIEWPORT_PADDING, aboveTop)
    setPlayerPopoverPosition({ left, top })
  }

  const openPlayerPopover = (row: PlayerRow, anchor: HTMLElement) => {
    if (row.empty || !row.playerId) return
    playerPopoverAnchor = anchor
    if (openPlayerId() !== row.playerId) setOpenPlayerId(row.playerId)
    updatePlayerPopoverPosition(anchor)
    queueMicrotask(() => updatePlayerPopoverPosition(anchor))
  }

  onSettled(() => {
    if (typeof document === 'undefined') return
    const handleClick = (event: MouseEvent) => {
      if (!suppressClick || !event.detail) return
      suppressClick = false
      event.preventDefault()
      event.stopPropagation()
    }
    const handlePointerDown = (event: PointerEvent) => {
      suppressClick = false
      if (!openPlayerId()) return
      const target = event.target
      if (!target) return
      const node = target as Node
      if (playerPopoverAnchor?.contains(node) || playerPopoverRef?.contains(node)) return
      closePlayerPopover()
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && drag) cancelDrag()
      if (event.key === 'Escape' && openPlayerId()) closePlayerPopover()
    }

    const handleViewportChange = () => {
      if (openPlayerId()) updatePlayerPopoverPosition()
    }

    document.addEventListener('click', handleClick, true)
    document.addEventListener('pointerdown', handlePointerDown, true)
    document.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', handleViewportChange)
    window.addEventListener('blur', cancelDrag)
    window.addEventListener('scroll', handleViewportChange, true)
    return () => {
      document.removeEventListener('click', handleClick, true)
      document.removeEventListener('pointerdown', handlePointerDown, true)
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleViewportChange)
      window.removeEventListener('blur', cancelDrag)
      drag?.preview?.remove()
      window.removeEventListener('scroll', handleViewportChange, true)
    }
  })

  const playerSlotMap = createMemo(() => {
    const map = new Map<string, number>()
    if (state().isTeamMode()) {
      for (const team of state().teamIndices())
        for (const row of state().teamRows(team)) if (row.playerId) map.set(row.playerId, row.slot)
    } else {
      for (const column of state().ffaColumns())
        for (const row of column) if (row.playerId) map.set(row.playerId, row.slot)
    }
    return map
  })

  const renderSignature = createMemo(() => {
    if (state().isTeamMode()) {
      return `team:${state()
        .teamIndices()
        .map(team => {
          const rows = state().teamRows(team)
          return `${team}[${rows.map(row => `${row.playerId ?? 'empty'}@${row.slot}`).join(',')}]`
        })
        .join('|')}`
    }

    return `ffa:${state()
      .ffaColumns()
      .map(
        (rows, columnIndex) => `${columnIndex}[${rows.map(row => `${row.playerId ?? 'empty'}@${row.slot}`).join(',')}]`,
      )
      .join('|')}`
  })

  createEffect(
    // Snapshots are reconciled into the same object, so read its fields to notice each new arrangement.
    () => {
      const event = state().arrangeEvent()
      return event ? { strategy: event.strategy, at: event.at } : null
    },
    arrangeEvent => {
      const arrangeKey = arrangeEvent ? `${arrangeEvent.strategy}:${arrangeEvent.at}` : null

      if (!hasInitializedArrangeKey) {
        hasInitializedArrangeKey = true
        lastSeenArrangeKey = arrangeKey
        return
      }

      if (!arrangeEvent || arrangeKey == null || arrangeKey === lastSeenArrangeKey) return
      lastSeenArrangeKey = arrangeKey
      armedArrangeKey = arrangeKey

      if (arrangeOverlayTimeout) clearTimeout(arrangeOverlayTimeout)
      setArrangeOverlayStrategy(arrangeEvent.strategy)
      setArrangeOverlayActive(true)
      arrangeOverlayTimeout = setTimeout(() => {
        arrangeOverlayTimeout = null
        setArrangeOverlayActive(false)
      }, ARRANGE_OVERLAY_VISIBLE_MS)
    },
  )

  createEffect(
    () => Boolean(openPlayerId() && !selectedPlayerRows().length),
    missing => {
      if (missing) closePlayerPopover()
    },
  )

  createEffect(
    () => ({ signature: renderSignature(), map: playerSlotMap() }),
    ({ signature, map }) => {
      let cancelled = false
      queueMicrotask(() => {
        if (cancelled) return
        const shouldAnimate =
          lastRenderSignature != null && signature !== lastRenderSignature && armedArrangeKey != null
        const newRects = new Map<string, DOMRect>()

        for (const playerId of map.keys()) {
          const el = elementsByPlayer.get(playerId)
          if (!el?.isConnected) continue
          const newRect = el.getBoundingClientRect()
          newRects.set(playerId, newRect)

          const prevRect = prevRectByPlayer.get(playerId)
          if (!prevRect) continue

          const dx = prevRect.left - newRect.left
          const dy = prevRect.top - newRect.top
          if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue
          if (!shouldAnimate) continue

          try {
            animateWithMotion(el, [{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'translate(0, 0)' }], {
              duration: FLIP_DURATION_MS,
              delay: ARRANGE_OVERLAY_LEAD_MS,
              easing: FLIP_EASING,
              fill: 'backwards',
            })
          } catch {}
        }

        prevRectByPlayer.clear()
        for (const [playerId, rect] of newRects) prevRectByPlayer.set(playerId, rect)
        for (const playerId of prevRectByPlayer.keys()) if (!map.has(playerId)) prevRectByPlayer.delete(playerId)

        lastRenderSignature = signature
        if (shouldAnimate) armedArrangeKey = null
      })
      return () => {
        cancelled = true
      }
    },
  )

  onSettled(() => () => {
    if (arrangeOverlayTimeout) clearTimeout(arrangeOverlayTimeout)
    elementsByPlayer.clear()
    prevRectByPlayer.clear()
    closePlayerPopover()
  })

  return (
    <div
      class="relative"
      onPointerDown={event => {
        if (
          event.button !== 0 ||
          drag ||
          !(event.target instanceof Element) ||
          event.target.closest('button, a, input')
        )
          return
        const row = seatAt(event.currentTarget, event.target)
        if (!row?.playerId || !state().permissions.canDragRow(row)) return
        const seat = event.target.closest<HTMLElement>('[data-slot]')!
        seat.setPointerCapture(event.pointerId)
        drag = { pointerId: event.pointerId, playerId: row.playerId, seat, x: event.clientX, y: event.clientY }
      }}
      onPointerMove={event => moveDrag(event.currentTarget, event)}
      onPointerUp={event => moveDrag(event.currentTarget, event, true)}
      onPointerCancel={event => {
        if (drag?.pointerId === event.pointerId) cancelDrag()
      }}
      onLostPointerCapture={event => {
        if (drag?.pointerId === event.pointerId) cancelDrag()
      }}
    >
      <Show
        when={state().isTeamMode()}
        fallback={
          <div class="draft-setup-team-columns gap-2 grid grid-cols-1 sm:gap-3 sm:grid-cols-2">
            <For each={state().ffaColumns()} keyed={false}>
              {rows => (
                <DraftSetupPlayerColumn
                  workspace={props.presentation === 'workspace'}
                  rankedRoles={state().rankedRoles()}
                  placement={state().placement()}
                  unranked={state().unranked()}
                  statsLabel={state().statsLabel()}
                  {...createPlayerColumnProps(
                    state(),
                    rows(),
                    flip,
                    openPlayerId(),
                    openPlayerPopover,
                    closePlayerPopover,
                  )}
                />
              )}
            </For>
          </div>
        }
      >
        <div
          class={
            state().isLargeTeamLobbyMode()
              ? 'flex flex-col gap-3 sm:gap-4 lg:flex-row lg:overflow-x-auto lg:pb-1'
              : 'draft-setup-team-columns gap-3 grid grid-cols-1 sm:gap-4 sm:grid-cols-2'
          }
        >
          <For each={state().teamIndices()}>
            {team => (
              <div class={state().isLargeTeamLobbyMode() ? 'min-w-0 lg:min-w-[280px] lg:flex-1' : undefined}>
                <div class="mb-1.5 flex gap-x-2 gap-y-1 items-center justify-between sm:mb-2 max-sm:flex-wrap sm:gap-3">
                  <div class="text-xs text-accent tracking-wider font-bold max-sm:whitespace-nowrap">
                    {props.presentation === 'workspace'
                      ? `${t('stats_team')} ${team + 1}`
                      : t('draft_setup_team_letter', { letter: String.fromCharCode(65 + team) })}
                    <Show when={props.presentation === 'workspace'}>
                      <span class="text-fg-subtle font-normal ml-2">
                        {
                          state()
                            .teamRows(team)
                            .filter(row => !row.empty).length
                        }
                        /{state().teamRows(team).length}
                      </span>
                    </Show>
                  </div>
                  <Show when={state().teamBalance(team)}>
                    {summary => (
                      <div
                        class={`text-xs text-accent font-semibold text-right whitespace-nowrap ${state().placement() ? 'w-[11ch] tabular-nums' : ''}`}
                        aria-label={formatTeamBalanceTitle(summary(), team)}
                      >
                        {Math.round(summary().probability * 100)}%
                        <Show when={formatTeamBalanceRange(summary())}>
                          {range => <span class="text-fg-subtle font-normal ml-1">({range()})</span>}
                        </Show>
                        <Show when={formatProjectedWinDelta(summary())}>
                          {delta => <span class="text-fg-subtle font-normal ml-1">{delta()}</span>}
                        </Show>
                      </div>
                    )}
                  </Show>
                </div>
                <DraftSetupPlayerColumn
                  workspace={props.presentation === 'workspace'}
                  rankedRoles={state().rankedRoles()}
                  placement={state().placement()}
                  unranked={state().unranked()}
                  statsLabel={state().statsLabel()}
                  {...createPlayerColumnProps(
                    state(),
                    state().teamRows(team),
                    flip,
                    openPlayerId(),
                    openPlayerPopover,
                    closePlayerPopover,
                  )}
                />
              </div>
            )}
          </For>
        </div>
      </Show>

      {/* Keep the dialog with its player and avoid a stale Show accessor when a seat move closes it. */}
      <For each={selectedPlayerRows()} keyed={row => row.playerId}>
        {row => (
          <Portal>
            <PlayerStatsPopover
              row={row()}
              rankedRoles={state().rankedRoles()}
              statsLabel={state().statsLabel()}
              placement={state().placement()}
              unranked={state().unranked()}
              style={playerPopoverStyle()}
              setRef={element => {
                playerPopoverRef = element
              }}
            />
          </Portal>
        )}
      </For>

      <div
        aria-hidden="true"
        data-arrange-overlay
        class={cn(
          'pointer-events-none absolute inset-0 flex items-center justify-center transition-opacity duration-300 max-sm:overflow-clip',
          overlayActive() ? 'opacity-100' : 'opacity-0',
        )}
      >
        <div class="bg-bg/14 inset-0 absolute" />
        <div
          class="rounded-full h-64 w-64 absolute"
          style={{
            background:
              'radial-gradient(circle, rgba(9, 9, 11, 0.78) 0%, rgba(9, 9, 11, 0.4) 38%, rgba(9, 9, 11, 0) 72%)',
            filter: 'blur(12px)',
          }}
        />
        <span
          class={cn(getArrangeOverlayIconClass(overlayStrategy()), 'relative text-5xl')}
          style={{
            color: '#b69a5c',
            filter: 'drop-shadow(0 2px 10px rgba(0, 0, 0, 0.6)) drop-shadow(0 0 22px rgba(200, 170, 110, 0.45))',
          }}
        />
      </div>
    </div>
  )
}

function findPlayerRow(state: DraftSetupPlayersPanelState, playerId: string | null): PlayerRow | null {
  if (!playerId) return null

  if (state.isTeamMode()) {
    for (const team of state.teamIndices()) {
      const row = state.teamRows(team).find(candidate => candidate.playerId === playerId)
      if (row) return row
    }
    return null
  }

  for (const rows of state.ffaColumns()) {
    const row = rows.find(candidate => candidate.playerId === playerId)
    if (row) return row
  }
  return null
}

function formatTeamBalanceRange(summary: LobbyBalanceTeamSummary): string | null {
  if (summary.uncertainty < 0.01) return null

  const lower = Math.round(Math.max(0, summary.probability - summary.uncertainty) * 100)
  const upper = Math.round(Math.min(1, summary.probability + summary.uncertainty) * 100)
  if (lower === upper) return null
  return `${lower}-${upper}%`
}

function formatProjectedWinDelta(summary: LobbyBalanceTeamSummary): string | null {
  const delta = summary.projectedWinDelta
  if (delta == null) return null
  return `${delta > 0 ? '+' : ''}${delta}`
}

function formatTeamBalanceTitle(summary: LobbyBalanceTeamSummary, team: number): string {
  const range = formatTeamBalanceRange(summary)
  const chance = Math.round(summary.probability * 100)
  const delta = formatProjectedWinDelta(summary)
  if (!delta)
    return range ? t('draft_setup_win_chance_range', { chance, range }) : t('draft_setup_win_chance', { chance })

  const teamLabel = t('draft_setup_team_letter', { letter: String.fromCharCode(65 + team) })
  return range
    ? t('draft_setup_win_chance_range_rating_change', { chance, range, delta, team: teamLabel })
    : t('draft_setup_win_chance_rating_change', { chance, delta, team: teamLabel })
}

function getArrangeOverlayIconClass(strategy: LobbyArrangeStrategy | null) {
  switch (strategy) {
    case 'balance':
      return 'i-ph:scales-bold'
    case 'shuffle-teams':
      return 'i-ph:arrows-clockwise-bold'
    default:
      return 'i-ph:shuffle-simple-bold'
  }
}

function DraftSetupPlayerColumn(
  props: ReturnType<typeof createPlayerColumnProps> & {
    workspace: boolean
    rankedRoles: RankedRoleOptionSnapshot[]
    unranked: boolean
    placement: boolean
    statsLabel: string
  },
) {
  return (
    <div class="flex flex-col gap-2">
      {/* Seats are keyed by player, so a moved player keeps its element and the move can animate. */}
      <For each={props.rows} keyed={row => row.key}>
        {row => (
          <PlayerChip
            workspace={props.workspace}
            rankedRoles={props.rankedRoles}
            placement={props.placement}
            unranked={props.unranked}
            statsLabel={props.statsLabel}
            row={row()}
            sessionId={props.sessionId}
            pending={props.pending}
            draggable={props.canDragRow(row())}
            dropActive={props.dragOverSlot === row().slot}
            showJoin={props.canJoinSlot(row())}
            controls={props.seatControls(row())}
            ready={props.isRowReady(row())}
            modCheck={props.rowModCheck(row())}
            flip={props.flip}
            popoverOpen={props.openPlayerId === row().playerId}
            onPreviewSeat={props.onPreviewSeat}
            onJoin={() => props.onJoin(row().slot)}
            onTransferHost={() => {
              const playerId = row().playerId
              if (playerId) props.onTransferHost(playerId)
            }}
            onRemove={() => props.onRemove(row().slot)}
            onOpenPlayer={anchor => props.onOpenPlayer(row(), anchor)}
            onClosePlayer={props.onClosePlayer}
          />
        )}
      </For>
    </div>
  )
}

function SeatCrown(props: { filled?: boolean }) {
  return (
    <svg
      style={{ width: '14px', height: '14px' }}
      viewBox="0 0 24 24"
      aria-hidden="true"
      fill={props.filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      stroke-width="2.25"
      stroke-linejoin="round"
    >
      <path d="M2 8l5.5 5L12 3l4.5 10L22 8l-2.5 11h-15Z" />
    </svg>
  )
}

function PlayerChip(props: {
  workspace: boolean
  rankedRoles: RankedRoleOptionSnapshot[]
  unranked: boolean
  placement: boolean
  statsLabel: string
  row: PlayerRow
  sessionId: string | null
  pending: boolean
  draggable: boolean
  dropActive: boolean
  showJoin: boolean
  controls: ReturnType<DraftSetupPlayersPanelState['permissions']['seatControls']>
  ready: boolean
  modCheck: ModCheckReport | undefined
  flip: PlayerFlipApi
  popoverOpen: boolean
  onPreviewSeat: DraftSetupPlayersPanelState['actions']['previewSeat']
  onJoin?: () => void
  onTransferHost?: () => void
  onRemove?: () => void
  onOpenPlayer?: (anchor: HTMLElement) => void
  onClosePlayer?: () => void
}) {
  let chipEl: HTMLDivElement | undefined
  const scouting = useScouting()
  // Workspace seats become scouting cards once the lobby's cards are loading or loaded.
  const scout = (): ScoutingView =>
    props.workspace && !props.row.empty && !props.row.pendingSelf
      ? scoutingView(scouting, props.row.playerId)
      : { kind: 'none' }
  const scoutCard = () => {
    const view = scout()
    return view.kind === 'card' ? view.card : null
  }

  const [hovered, setHovered] = createSignal(false)
  const [focused, setFocused] = createSignal(false)
  createEffect(
    () => (props.placement && props.showJoin && !props.pending && (hovered() || focused()) ? props.row.slot : null),
    slot => {
      if (slot == null) return
      props.onPreviewSeat(slot)
      return () => props.onPreviewSeat(current => (current === slot ? null : current))
    },
  )

  const [cardOpen, setCardOpen] = createSignal(false)
  const filled = () => !props.row.empty && !props.row.pendingSelf
  const openPlayer = (anchor: HTMLElement) => {
    if (!props.workspace && filled() && !props.pending) props.onOpenPlayer?.(anchor)
  }

  const handlePrimaryAction = (anchor: HTMLElement, openOnPlayer: boolean) => {
    if (props.row.empty) {
      if (props.showJoin && !props.pending) props.onJoin?.()
      return
    }

    if (!openOnPlayer) return
    // The workspace card opens with a click on the seat, from the keyboard too.
    if (props.workspace) anchor.click()
    else openPlayer(anchor)
  }

  createEffect(
    () => ({ playerId: props.row.playerId, flip: props.flip }),
    ({ playerId, flip }) => {
      const el = chipEl
      if (!el || !playerId) return
      flip.register(playerId, el)
      return () => flip.unregister(playerId, el)
    },
  )

  const hostMark = () => (
    <Show when={props.row.isHost}>
      <span role="img" aria-label={t('host')} class="text-accent shrink-0 grid size-6 place-items-center">
        <SeatCrown filled />
      </span>
    </Show>
  )
  const joinButton = () => (
    <Show when={props.showJoin && !props.pending}>
      <IconButton
        label={t('lobby_join_seat')}
        variant="plain"
        size="xs"
        class="draft-setup-seat-actions"
        onClick={event => {
          event.stopPropagation()
          props.onJoin?.()
        }}
      >
        <span class="i-ph-plus-bold text-sm" aria-hidden="true" />
      </IconButton>
    </Show>
  )
  const makeHostButton = () => (
    <Show when={props.controls === 'manage'}>
      <IconButton
        label={t('draft_setup_make_host', { name: props.row.name })}
        variant="plain"
        size="xs"
        tone="accent"
        class="draft-setup-seat-actions"
        onClick={event => {
          event.stopPropagation()
          props.onTransferHost?.()
        }}
      >
        <SeatCrown />
      </IconButton>
    </Show>
  )
  const readyAndRemove = () => (
    <span
      class={cn(
        'relative flex gap-1 items-center justify-center',
        props.controls && props.ready && 'draft-setup-ready-swap',
      )}
    >
      <Show when={props.ready}>
        <svg
          role="img"
          aria-label={t('lobby_ready')}
          data-ready-mark
          class="text-accent shrink-0 size-6"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
        >
          <path d="M7 12l3.5 3.5L17 9" />
        </svg>
      </Show>
      <Show when={props.controls}>
        <IconButton
          label={
            props.controls === 'leave'
              ? t('draft_setup_leave_lobby')
              : t('draft_setup_remove_player', { name: props.row.name })
          }
          variant="plain"
          size="xs"
          tone="danger"
          class="draft-setup-seat-actions"
          onClick={event => {
            event.stopPropagation()
            props.onRemove?.()
          }}
        >
          <span class="i-ph-x-bold text-base" aria-hidden="true" />
        </IconButton>
      </Show>
    </span>
  )

  const seat = () => (
    <div
      ref={chipEl}
      data-slot={props.row.slot}
      class={cn(
        'draft-setup-seat group flex items-center gap-1.5 rounded-md px-2 border transition-colors sm:gap-2 sm:px-3',
        props.row.empty ? 'bg-white/4 text-fg-subtle border-transparent' : 'bg-white/8 border-transparent',
        props.row.pendingSelf && 'opacity-45',
        props.row.empty && props.showJoin && !props.pending && 'hover:bg-white/8 cursor-pointer',
        !props.row.empty && !props.draggable && !props.row.pendingSelf && 'hover:bg-white/10 cursor-pointer',
        !props.row.empty && !props.draggable && !props.controls && !props.row.pendingSelf && 'cursor-default',
        props.draggable && !props.pending && 'touch-none select-none cursor-grab active:cursor-grabbing',
        props.dropActive && 'border-accent/65 border-dashed bg-accent/8',
      )}
      role={props.row.empty && !props.showJoin ? undefined : 'button'}
      tabindex={(props.row.empty && !props.showJoin) || props.pending ? undefined : 0}
      aria-haspopup={!props.row.empty ? 'dialog' : undefined}
      aria-expanded={
        !props.row.empty ? ((props.workspace ? cardOpen() : props.popoverOpen) ? 'true' : 'false') : undefined
      }
      onPointerEnter={event => {
        if (event.pointerType !== 'touch' && !event.buttons) setHovered(true)
        openPlayer(event.currentTarget)
      }}
      onPointerLeave={() => {
        setHovered(false)
        props.onClosePlayer?.()
      }}
      onFocusIn={event => setFocused(event.target instanceof Element && event.target.matches(':focus-visible'))}
      onFocusOut={() => setFocused(false)}
      onFocus={event => openPlayer(event.currentTarget)}
      onBlur={() => props.onClosePlayer?.()}
      onClick={event => handlePrimaryAction(event.currentTarget, false)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        handlePrimaryAction(event.currentTarget, true)
      }}
      draggable="false"
    >
      <VoiceSpeakingIdentity
        playerId={props.row.playerId}
        sessionId={props.sessionId}
        class="flex flex-1 gap-2 min-w-0 items-center"
      >
        <span class="draft-setup-seat-avatar flex shrink-0 h-5 w-5 items-center justify-center">
          <Show
            when={!props.row.empty && props.row.avatarUrl}
            fallback={<span class="i-ph-user-bold text-sm text-fg-subtle" />}
          >
            {avatar => (
              <img
                src={avatar()}
                alt={props.row.name}
                draggable="false"
                class="rounded-full h-5 w-5 pointer-events-none object-cover"
              />
            )}
          </Show>
        </span>

        <span class="text-sm flex-1 min-w-0">
          <span class="draft-setup-seat-name block truncate">
            <Show when={props.workspace && filled() && props.row.playerId} fallback={props.row.name}>
              {playerId => (
                <a
                  class="draft-setup-seat-profile"
                  href={profileHref(playerId())}
                  tabindex={-1}
                  draggable="false"
                  // A tap shows the card, which has its own link.
                  onClick={event => 'pointerType' in event && event.pointerType === 'touch' && event.preventDefault()}
                >
                  {props.row.name}
                </a>
              )}
            </Show>
          </span>
          <Show when={props.workspace && !props.row.empty}>
            <SeatLine
              view={scout()}
              row={props.row}
              rankedRoles={props.rankedRoles}
              placement={props.placement}
              unranked={props.unranked}
            />
          </Show>
        </span>
      </VoiceSpeakingIdentity>

      <Show
        when={props.workspace}
        fallback={
          <>
            <ModCheckMark report={props.modCheck} />
            {hostMark()}
            {joinButton()}
            <Show when={props.controls || props.ready}>
              <span class="flex shrink-0 gap-0.5 items-center">
                {makeHostButton()}
                {readyAndRemove()}
              </span>
            </Show>
          </>
        }
      >
        {/* While the season loads, its space is already there so the name doesn't change width. */}
        <Show when={scout().kind === 'loading' || scoutCard()?.record.games}>
          <span class="draft-setup-seat-record">
            <Show when={scoutCard()}>
              {card => <RecordText wins={card().record.wins} games={card().record.games} />}
            </Show>
          </span>
          <span class="draft-setup-seat-leaders">
            <For each={scoutCard()?.leaders.slice(0, 3)}>
              {leader => <LeaderPortrait leaderId={leader.leaderId} size={24} plain />}
            </For>
          </span>
        </Show>
        {/* Each mark and button has its own place, so they line up from seat to seat. */}
        <span class="draft-setup-seat-slots">
          <span>
            <ModCheckMark report={props.modCheck} />
          </span>
          <span>
            {hostMark()}
            {makeHostButton()}
          </span>
          <span>
            {joinButton()}
            <Show when={props.controls || props.ready}>{readyAndRemove()}</Show>
          </span>
        </span>
      </Show>
    </div>
  )

  return (
    <Show when={props.workspace} fallback={seat()}>
      <HoverPopover
        class="draft-setup-player-card"
        anchorClass="draft-setup-seat-anchor"
        side="right"
        beside
        press
        label={t('draft_setup_player_stats', { name: props.row.name })}
        enabled={filled()}
        ignore={filled() && !props.pending ? undefined : '[data-slot]'}
        resetKey={`${props.row.slot}:${props.row.playerId}`}
        onOpenChange={setCardOpen}
        content={() => (
          <SeatPlayerCard
            view={scout()}
            row={props.row}
            rankedRoles={props.rankedRoles}
            statsLabel={props.statsLabel}
            placement={props.placement}
            unranked={props.unranked}
          />
        )}
      >
        {seat()}
      </HoverPopover>
    </Show>
  )
}

/** The seat's second line: rank and RP, or why there is none. It always takes one line, so seats keep one height. */
function SeatLine(props: {
  view: ScoutingView
  row: PlayerRow
  rankedRoles: RankedRoleOptionSnapshot[]
  placement: boolean
  unranked: boolean
}) {
  const card = () => (props.view.kind === 'card' ? props.view.card : null)
  const rankColor = () =>
    rankedRoleColor(props.rankedRoles, card()?.rank?.tier, { minimum: card()?.rank?.divisionMinimum })
  const showsRating = () => !props.unranked && (!props.placement || !!props.row.balanceRating?.seasonGames)
  const rating = () => `${formatRating(props.row.balanceRating)} ${t('results_rp')}`
  const supplied = () => {
    const { rankedRole, balanceRating } = props.row
    if (rankedRole) {
      const label = formatRankedRole(rankedRole, props.rankedRoles).label
      return rankedRole.overallRating == null && balanceRating && showsRating() ? `${label} ${rating()}` : label
    }
    if (!balanceRating) return null
    if (showsRating()) return rating()
    return props.placement && !props.unranked ? t('stats_unranked') : null
  }
  return (
    <Switch>
      <Match when={props.view.kind === 'loading'}>
        <span class="draft-setup-seat-line">
          <Skeleton width="120px" height={12} />
        </span>
      </Match>
      <Match when={props.view.kind === 'empty'}>
        <span class="draft-setup-seat-line cu-scout-empty">{t('scouting_no_games')}</span>
      </Match>
      <Match when={card()}>
        {value => (
          <Show
            when={value().rank}
            fallback={
              <span class="draft-setup-seat-line cu-scout-empty">
                {t(value().record.games ? 'stats_unranked' : 'scouting_no_games')}
              </span>
            }
          >
            <span class="draft-setup-seat-line">
              <ScoutingRank card={value()} color={rankColor()} />
            </span>
          </Show>
        )}
      </Match>
      <Match when={supplied()}>{text => <span class="draft-setup-seat-line cu-scout-empty">{text()}</span>}</Match>
    </Switch>
  )
}

/** The avatar, name and season ranks at the top of a player's card. */
function PlayerCardHead(props: { row: PlayerRow; rankedRoles: RankedRoleOptionSnapshot[]; fullName?: boolean }) {
  const role = createMemo(() => formatRankedRole(props.row.rankedRole, props.rankedRoles, { withRating: false }))
  return (
    <div class="flex gap-3 items-start">
      <div class="rounded-full bg-white/8 flex shrink-0 h-11 w-11 ring-1 ring-white/12 items-center justify-center overflow-hidden">
        <Show when={props.row.avatarUrl} fallback={<span class="i-ph:user-bold text-lg text-fg-subtle" />}>
          {avatar => <img src={avatar()} alt="" class="h-full w-full object-cover" draggable="false" />}
        </Show>
      </div>
      <div class="flex-1 min-w-0">
        <div class={cn(props.fullName ? '[overflow-wrap:anywhere]' : 'truncate', 'text-sm font-semibold text-fg')}>
          <Show when={props.fullName && props.row.playerId} fallback={props.row.name}>
            {playerId => (
              <a class="draft-setup-player-profile" href={profileHref(playerId())}>
                {props.row.name}
              </a>
            )}
          </Show>
        </div>
        <div class="mt-1 flex flex-wrap gap-1 max-h-[52px] content-start overflow-hidden">
          <Show when={props.row.balanceRating?.seasonNumber || role().label !== 'Unassigned'}>
            <span
              class="text-[11px] leading-none font-semibold px-2 border rounded-full bg-bg-muted/40 inline-flex shrink-0 h-6 max-w-full whitespace-nowrap items-center"
              style={buildRolePillStyle(role().color)}
            >
              {props.row.balanceRating?.seasonNumber ? `S${props.row.balanceRating.seasonNumber} ` : ''}
              {role().label === 'Unassigned' ? t('stats_unranked') : role().label}
            </span>
          </Show>
          <For each={props.row.balanceRating?.pastRanks ?? []}>
            {rank => {
              const past = () =>
                formatRankedRole(
                  { tier: rank.tier, sourceMode: null, label: rank.label, division: rank.division },
                  props.rankedRoles,
                )
              return (
                <span
                  class="text-[11px] leading-none font-semibold px-2 border rounded-full bg-bg-muted/40 inline-flex shrink-0 h-6 max-w-full whitespace-nowrap items-center"
                  style={buildRolePillStyle(past().color)}
                >
                  S{rank.seasonNumber} {past().label}
                </span>
              )
            }}
          </For>
        </div>
      </div>
    </div>
  )
}

/** A row's place on its ladder, or Unranked while it has none. */
function ladderPosition(row: PlayerRow, placement: boolean, unranked: boolean) {
  const rating = row.balanceRating
  const needsModeRank = placement && !unranked && !!rating?.seasonGames && shownModeRank(row, placement) === null
  if (unranked || needsModeRank || !rating?.rank) return t('stats_unranked')
  if (placement && (rating.seasonGames ?? 0) < LEADERBOARD_MIN_GAMES) return t('stats_unranked')
  return `#${rating.rank}`
}

function shownModeRank(row: PlayerRow, placement: boolean) {
  const rating = row.balanceRating
  if (placement && (rating?.seasonGames ?? 0) < PUBLIC_RANK_REQUIREMENTS.qualification) return null
  return rating?.modeRank
}

/** Rank, RP, position and record from the lobby's own ratings. */
function PlayerCardStats(props: {
  row: PlayerRow
  rankedRoles: RankedRoleOptionSnapshot[]
  statsLabel: string
  placement: boolean
  unranked: boolean
}) {
  const unplayed = () => props.placement && !props.row.balanceRating?.seasonGames
  const modeRole = createMemo(() => {
    const rank = shownModeRank(props.row, props.placement)
    if (props.unranked || rank === undefined) return null
    if (rank === null) return { label: t('stats_unranked'), color: null }
    return formatRankedRole({ ...rank, sourceMode: null }, props.rankedRoles)
  })

  return (
    <>
      <div class="mb-1.5 mt-3 grid grid-cols-[1fr_0.85fr_1.2fr] items-center">
        <div class="text-center min-w-0">
          <Show when={modeRole()}>
            {mode => (
              <span
                class="text-[11px] leading-none font-semibold px-2 py-1 align-middle border rounded-full bg-bg-muted/40 max-w-full inline-block truncate"
                style={buildRolePillStyle(mode().color)}
              >
                {mode().label}
              </span>
            )}
          </Show>
        </div>
        <div class="text-[10px] text-fg-subtle tracking-wide font-semibold px-1 text-right col-span-2 min-w-0 truncate">
          {props.statsLabel}
        </div>
      </div>
      <div
        data-player-stats
        class="text-center rounded-lg bg-white/5 grid grid-cols-[1fr_0.85fr_1.2fr] divide-white/8 divide-x"
      >
        <div class="px-1 py-2 min-w-0">
          <div class="text-sm text-fg font-semibold">
            {formatRating(props.row.balanceRating, props.unranked || unplayed())}
          </div>
          <div class="text-[10px] text-fg-muted tracking-wider mt-0.5 uppercase">{t('results_rp')}</div>
        </div>
        <div class="px-1 py-2 min-w-0">
          <div class="text-sm text-fg font-semibold">{ladderPosition(props.row, props.placement, props.unranked)}</div>
          <div class="text-[10px] text-fg-muted tracking-wider mt-0.5 uppercase">{t('leaderboard_rank')}</div>
        </div>
        <div class="px-1 py-2 min-w-0">
          <div class="text-sm text-fg font-semibold">
            {formatRecord(props.row.balanceRating)}{' '}
            <span class="text-xs text-fg-subtle font-normal">({formatWinRate(props.row.balanceRating)})</span>
          </div>
          <div class="text-[10px] text-fg-muted tracking-wider mt-0.5 uppercase">{t('draft_setup_record')}</div>
        </div>
      </div>
    </>
  )
}

function PlayerStatsPopover(props: {
  row: PlayerRow
  rankedRoles: RankedRoleOptionSnapshot[]
  statsLabel: string
  placement: boolean
  unranked: boolean
  style: { left: string; top: string } | undefined
  setRef: (element: HTMLDivElement) => void
}) {
  return (
    <div
      ref={props.setRef}
      role="dialog"
      aria-label={t('draft_setup_player_stats', { name: props.row.name })}
      class="p-3 border border-white/12 rounded-xl bg-bg-subtle/98 max-w-[calc(100vw-1rem)] w-80 pointer-events-none shadow-2xl shadow-black/35 fixed z-50 backdrop-blur-md"
      style={props.style}
    >
      <PlayerCardHead row={props.row} rankedRoles={props.rankedRoles} />
      <PlayerCardStats
        row={props.row}
        rankedRoles={props.rankedRoles}
        statsLabel={props.statsLabel}
        placement={props.placement}
        unranked={props.unranked}
      />
    </div>
  )
}

/** A workspace seat's card: what the seat has no room for, from the season card the lobby already loaded. */
function SeatPlayerCard(props: {
  view: ScoutingView
  row: PlayerRow
  rankedRoles: RankedRoleOptionSnapshot[]
  statsLabel: string
  placement: boolean
  unranked: boolean
}) {
  const card = () => (props.view.kind === 'card' ? props.view.card : null)
  const badges = () =>
    (card()?.tags ?? []).flatMap(tag => {
      const badge = tagBadge(tag)
      return badge ? [badge] : []
    })
  const position = () => {
    const rank = card()?.rank?.rank
    const value =
      props.row.balanceRating || !rank ? ladderPosition(props.row, props.placement, props.unranked) : `#${rank}`
    return value.startsWith('#') ? value : null
  }
  // The seat shows RP only beside a rank, so a player still waiting for one has it here.
  const unrankedRating = () => {
    const rating = props.row.balanceRating
    return !card()?.rank && !props.unranked && rating?.publicRating != null ? rating : null
  }
  // Narrow seats drop the rank's name, so show it here unless the season rank above already says it.
  const modeRank = () => {
    const rank = card()?.rank
    if (!rank?.label) return null
    const season = formatRankedRole(props.row.rankedRole, props.rankedRoles, { withRating: false }).label
    return rank.label === season ? null : rank
  }
  return (
    <>
      <PlayerCardHead row={props.row} rankedRoles={props.rankedRoles} fullName />
      <Show
        when={card() || (props.view.kind !== 'none' && !props.row.balanceRating)}
        fallback={
          <Show when={props.row.balanceRating}>
            <PlayerCardStats
              row={props.row}
              rankedRoles={props.rankedRoles}
              statsLabel={props.statsLabel}
              placement={props.placement}
              unranked={props.unranked}
            />
          </Show>
        }
      >
        <div class="draft-setup-player-more">
          <div class="draft-setup-player-row">
            <span>{props.statsLabel}</span>
            <Show
              when={card()?.record.games}
              fallback={
                <Show when={props.view.kind !== 'loading'} fallback={<Skeleton width="120px" height={16} />}>
                  <span class="draft-setup-player-note">{t('scouting_no_games')}</span>
                </Show>
              }
            >
              <span class="draft-setup-player-rank">
                <Show when={modeRank()}>
                  {rank => (
                    <RankEmblem
                      tier={rank().tier}
                      label={rank().label}
                      color={rankedRoleColor(props.rankedRoles, rank().tier, { minimum: rank().divisionMinimum })}
                      size={14}
                      showLabel
                    />
                  )}
                </Show>
                <Show when={unrankedRating()}>
                  {rating => (
                    <span>
                      {formatRating(rating())} {t('results_rp')}
                    </span>
                  )}
                </Show>
                <Show when={position()} fallback={modeRank() ? null : <strong>{t('stats_unranked')}</strong>}>
                  <strong>
                    {t('leaderboard_rank')} {position()}
                  </strong>
                </Show>
              </span>
            </Show>
          </div>
          <Show when={card()?.recent.length}>
            <div class="draft-setup-player-row">
              <span>{t('profile_recent_form')}</span>
              <FormSquares results={card()!.recent.map(result => result.result)} />
            </div>
          </Show>
          <Show when={card()?.leaders.length}>
            <div>
              <div class="draft-setup-player-row">
                <span>{t('leaderboard_most_played')}</span>
              </div>
              <ul class="draft-setup-player-leaders">
                <For each={card()?.leaders.slice(0, 3)}>
                  {leader => (
                    <li>
                      <A href={`/leaders/${encodeURIComponent(leader.leaderId)}`}>
                        <LeaderPortrait leaderId={leader.leaderId} size={32} plain />
                        {leaderInfo(leader.leaderId)?.name ?? leader.leaderId}
                      </A>
                      <span class="cu-num">
                        {formatStatistic(leader.games)} {t('stats_games_short')}
                      </span>
                      <strong class="cu-num">{formatPercent(winRate(leader.wins, leader.games))}</strong>
                    </li>
                  )}
                </For>
              </ul>
            </div>
          </Show>
          <Show when={badges().length}>
            <ul class="draft-setup-player-badges">
              <For each={badges()}>
                {badge => (
                  <li>
                    <Show
                      when={badge.icon.startsWith('i-')}
                      fallback={<img class="cu-badge-icon" src={badge.icon} alt="" />}
                    >
                      <span class={['cu-badge-icon', badge.icon]} aria-hidden="true" />
                    </Show>
                    <span>{badge.label}</span>
                    <span>
                      <For each={badge.fact}>{line => <span class="block">{line}</span>}</For>
                    </span>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </Show>
    </>
  )
}

export function formatRating(rating: PlayerRow['balanceRating'], unranked = false): string {
  if (unranked) return t('stats_unranked')
  if (!rating) return String(PUBLIC_RATING_START)
  return rating.publicRating == null ? t('draft_setup_pending') : String(Math.round(rating.publicRating))
}

export function formatRecord(rating: PlayerRow['balanceRating']): string {
  const gamesPlayed = Math.max(0, rating?.seasonGames ?? 0)
  const wins = Math.max(0, Math.min(gamesPlayed, rating?.seasonWins ?? 0))
  return `${wins}-${gamesPlayed - wins}`
}

export function formatWinRate(rating: PlayerRow['balanceRating']): string {
  const gamesPlayed = Math.max(0, rating?.seasonGames ?? 0)
  if (gamesPlayed === 0) return '0%'
  return `${Math.round(((rating?.seasonWins ?? 0) / gamesPlayed) * 100)}%`
}

export function formatRankedRole(
  rankedRole: PlayerRow['rankedRole'],
  rankedRoles: RankedRoleOptionSnapshot[],
  options: { withRating?: boolean } = {},
): { label: string; color: string | null } {
  if (!rankedRole) return { label: 'Unassigned', color: null }
  const option = rankedRoles.find(candidate => candidate.tier === rankedRole.tier) ?? null
  const division =
    rankedRole.division == null ? null : option?.divisions?.find(entry => entry.division === rankedRole.division)
  const suffix = rankDivisionSuffix(rankedRole.division ?? 0)
  const label =
    rankedRole.label ??
    division?.label ??
    (option ? `${option.label}${suffix}` : null) ??
    `${t('draft_setup_rank_number', { rank: competitiveTierNumber(rankedRole.tier) ?? '?' })}${suffix}`
  return {
    label:
      label +
      (options.withRating !== false && rankedRole.overallRating != null
        ? ` ${formatPublicRankRating(rankedRole.overallRating, rankedRole.tier)} RP`
        : ''),
    color: rankedRoleColor(rankedRoles, rankedRole.tier, { division: rankedRole.division }),
  }
}

function createPlayerColumnProps(
  state: DraftSetupPlayersPanelState,
  rows: PlayerRow[],
  flip: PlayerFlipApi,
  openPlayerId: string | null,
  openPlayerPopover: (row: PlayerRow, anchor: HTMLElement) => void,
  closePlayerPopover: () => void,
) {
  return {
    rows,
    sessionId: state.sessionId(),
    flip,
    openPlayerId,
    pending: state.pending.locked(),
    dragOverSlot: state.dragOverSlot(),
    canDragRow: state.permissions.canDragRow,
    canJoinSlot: state.permissions.canJoinSlot,
    seatControls: state.permissions.seatControls,
    isRowReady: state.isRowReady,
    rowModCheck: state.rowModCheck,
    onPreviewSeat: state.actions.previewSeat,
    onJoin: state.actions.join,
    onTransferHost: state.actions.transferHost,
    onRemove: state.actions.remove,
    onOpenPlayer: openPlayerPopover,
    onClosePlayer: closePlayerPopover,
  }
}
