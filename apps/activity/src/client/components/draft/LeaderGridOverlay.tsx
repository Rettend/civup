import type { LeaderListNeighborState } from './LeaderCard'
import type {
  CivBlitzCategoryOptions,
  CivBlitzComponent,
  CivBlitzComponentCategory,
  CivBlitzPartialKit,
  Leader,
} from '@civup/game'
import type { JSX } from '@solidjs/web'
import type { LeaderTagCategory } from '~/client/lib/leader-tags'
import { throttle } from '@solid-primitives/scheduled'
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onSettled,
  Show,
  Switch,
  untrack,
} from 'solid-js'
import {
  CIV_BLITZ_CATEGORIES,
  factions,
  getCivBlitzRegistry,
  getCivBlitzStepCategories,
  getLeaders,
  searchFactions,
  searchLeaders,
} from '@civup/game'
import { resolveAssetUrl } from '~/client/lib/asset-url'
import { cn } from '~/client/lib/css'
import {
  getFilterTagOptions,
  getLeaderTagMeta,
  leaderMatchesTagFilters,
  TAG_CATEGORY_LABELS,
  TAG_CATEGORY_ORDER,
} from '~/client/lib/leader-tags'
import { isWideWangQuery, WIDE_WANG_AUDIO_URL, WIDE_WANG_TRANSCRIPT } from '~/client/lib/wide-wang-easter-egg'
import {
  activeTagFilterCount,
  banSelections,
  banSelectionStepToken,
  canOpenLeaderGrid,
  canSendPickPreview,
  clearSelections,
  clearTagFilters,
  currentPickTargetSeatIndex,
  currentStep,
  dealtCivIds,
  detailLeaderId,
  draftStore,
  gridExpanded,
  gridOpen,
  gridViewMode,
  getPreviewPicksForSeat,
  hasSubmitted,
  hiddenDraftLeaderSelections,
  hydratedPickPreviewToken,
  isHiddenDraftComplete,
  isCivBlitzDraft,
  isMyTurn,
  isRandomSelected,
  isRedDeathDraft,
  phaseAccent,
  pickSelections,
  searchQuery,
  selectedLeader,
  sendBan,
  sendCivBlitzSubmit,
  sendPick,
  sendPreview,
  setBanSelections,
  setBanSelectionStepToken,
  setDetailLeaderId,
  setGridExpanded,
  setGridOpen,
  setGridViewMode,
  setHydratedPickPreviewToken,
  setIsRandomSelected,
  setPickSelections,
  setSearchQuery,
  setSelectedLeader,
  tagFilters,
  toggleHiddenDraftLeaderSelection,
  toggleTagFilter,
} from '~/client/stores'
import { floatingController } from '../ui/floating-controller'
import { allowsDuplicateDraftPicks } from './draftAvailability'
import {
  computeListItemBorderRadius,
  computeListItemBoxShadow,
  createLeaderAvailability,
  LeaderCard,
  LeaderListItem,
} from './LeaderCard'
import { LeaderDetailPanel } from './LeaderDetailPanel'

const DOCKED_PANEL_MIN_WIDTH = 1280
const PREVIEW_THROTTLE_MS = 60
const RETTEND_QUERY = 'rettend'
const RETTEND_LEADER_ID = 'ottomans-suleiman-kanuni'
const CIV_BLITZ_CATEGORY_LABELS: Record<CivBlitzComponentCategory, string> = {
  civilizationAbility: 'Civilization Ability',
  leaderAbility: 'Leader Ability',
  infrastructure: 'Unique Infrastructure',
  unit: 'Unique Unit',
}
const CIV_BLITZ_CATEGORY_ICONS: Record<CivBlitzComponentCategory, string> = {
  civilizationAbility: 'i-ph:flag-duotone',
  leaderAbility: 'i-ph:user-duotone',
  infrastructure: 'i-ph:factory-duotone',
  unit: 'i-ph:horse-duotone',
}
const CIV_BLITZ_MULTI_LIST_FOUR_COLUMN_MIN_WIDTH_REM = 56
const CIV_BLITZ_SECTION_HEADER_CLASS = 'px-1.5 py-1 leading-none text-fg-subtle tracking-widest font-semibold uppercase'
const CIV_BLITZ_SECTION_HEADER_STYLE = { 'font-size': '10px' }

interface HoverTooltip {
  name: string
  civ: string
  tags: string[]
  x: number
  y: number
}

interface TooltipPosition {
  left: number
  top: number
}

function normalizeRettendQuery(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, ' ')
}

function isRettendQuery(value: string): boolean {
  return normalizeRettendQuery(value) === RETTEND_QUERY
}

function resolveTooltipPosition(x: number, y: number, width: number, height: number): TooltipPosition {
  const gap = 14
  const edge = 8

  if (typeof window === 'undefined') return { left: x + gap, top: y + gap }

  const vw = window.innerWidth
  const vh = window.innerHeight

  let left = x + gap
  if (left + width + edge > vw) left = x - gap - width
  left = Math.max(edge, Math.min(left, vw - width - edge))

  let top = y + gap
  if (top + height + edge > vh) top = y - gap - height
  top = Math.max(edge, Math.min(top, vh - height - edge))

  return { left, top }
}

function parseHydrationSeatIndex(token: string | null): number | null {
  if (!token) return null
  const rawSeatIndex = token.split(':').at(-1)
  if (rawSeatIndex == null) return null

  const seatIndex = Number(rawSeatIndex)
  return Number.isInteger(seatIndex) ? seatIndex : null
}

function createCivBlitzEntryKey(category: CivBlitzComponentCategory, componentId: string): string {
  return `${category}:${componentId}`
}

function hasCivBlitzKitEntries(kit: CivBlitzPartialKit): boolean {
  return CIV_BLITZ_CATEGORIES.some(category => kit[category] != null)
}

function sameCivBlitzKit(a: CivBlitzPartialKit, b: CivBlitzPartialKit): boolean {
  return CIV_BLITZ_CATEGORIES.every(category => a[category] === b[category])
}

function pruneCivBlitzKit(
  kit: CivBlitzPartialKit,
  categories: CivBlitzComponentCategory[],
  options: CivBlitzCategoryOptions,
): CivBlitzPartialKit {
  const next: CivBlitzPartialKit = {}
  for (const category of categories) {
    const componentId = kit[category]
    if (componentId && options[category].includes(componentId)) next[category] = componentId
  }
  return next
}

function buildCivBlitzPreviewKit(
  componentIds: string[],
  categories: CivBlitzComponentCategory[],
  options: CivBlitzCategoryOptions,
): CivBlitzPartialKit {
  const kit: CivBlitzPartialKit = {}
  for (const componentId of componentIds) {
    for (const category of categories) {
      if (kit[category] || !options[category].includes(componentId)) continue
      kit[category] = componentId
      break
    }
  }
  return kit
}

function sortCivBlitzDisplayOptions(
  options: CivBlitzCategoryOptions,
  componentMap: Map<string, CivBlitzComponent>,
  leaderMap: Map<string, Leader>,
): CivBlitzCategoryOptions {
  return {
    civilizationAbility: sortCivBlitzComponentIds(
      'civilizationAbility',
      options.civilizationAbility,
      componentMap,
      leaderMap,
    ),
    leaderAbility: sortCivBlitzComponentIds('leaderAbility', options.leaderAbility, componentMap, leaderMap),
    infrastructure: [...options.infrastructure],
    unit: [...options.unit],
  }
}

function sortCivBlitzComponentIds(
  category: CivBlitzComponentCategory,
  componentIds: readonly string[],
  componentMap: Map<string, CivBlitzComponent>,
  leaderMap: Map<string, Leader>,
): string[] {
  if (category !== 'civilizationAbility' && category !== 'leaderAbility') return [...componentIds]

  const originalIndex = new Map(componentIds.map((componentId, index) => [componentId, index]))
  return [...componentIds].sort((leftId, rightId) => {
    const left = componentMap.get(leftId)
    const right = componentMap.get(rightId)
    const labelCompare = getCivBlitzDisplaySortLabel(category, left, leaderMap).localeCompare(
      getCivBlitzDisplaySortLabel(category, right, leaderMap),
    )
    if (labelCompare !== 0) return labelCompare

    const componentCompare = (left?.name ?? leftId).localeCompare(right?.name ?? rightId)
    if (componentCompare !== 0) return componentCompare

    return (originalIndex.get(leftId) ?? 0) - (originalIndex.get(rightId) ?? 0)
  })
}

function createEmptyCivBlitzOptions(): CivBlitzCategoryOptions {
  return {
    civilizationAbility: [],
    leaderAbility: [],
    infrastructure: [],
    unit: [],
  }
}

function appendLockedCivBlitzOptions(
  options: CivBlitzCategoryOptions,
  lockedKits: Record<number, CivBlitzPartialKit>,
): CivBlitzCategoryOptions {
  const next: CivBlitzCategoryOptions = {
    civilizationAbility: [...options.civilizationAbility],
    leaderAbility: [...options.leaderAbility],
    infrastructure: [...options.infrastructure],
    unit: [...options.unit],
  }

  for (const kit of Object.values(lockedKits)) {
    for (const category of CIV_BLITZ_CATEGORIES) {
      const componentId = kit[category]
      if (componentId && !next[category].includes(componentId)) next[category].push(componentId)
    }
  }

  return next
}

function getCivBlitzDisplaySortLabel(
  category: CivBlitzComponentCategory,
  component: CivBlitzComponent | undefined,
  leaderMap: Map<string, Leader>,
): string {
  if (!component) return ''
  if (category === 'civilizationAbility') return component.civilization ?? component.name
  return leaderMap.get(component.sourceLeaderId)?.name ?? component.name
}

function computeListNeighborMap(
  itemIds: string[],
  columns: number,
  isSelected: (id: string) => boolean,
  hoveredIndex: number | null,
): Map<string, LeaderListNeighborState> {
  const n = itemIds.length
  const c = Math.max(1, Math.min(columns, n || 1))
  const map = new Map<string, LeaderListNeighborState>()

  if (n === 0) return map

  const base = Math.floor(n / c)
  const remainder = n % c

  const colStarts: number[] = []
  const colHeights: number[] = []
  let start = 0
  for (let j = 0; j < c; j++) {
    colStarts.push(start)
    const h = base + (j < remainder ? 1 : 0)
    colHeights.push(h)
    start += h
  }

  for (let i = 0; i < n; i++) {
    // Unselected rows aren't styled by their neighbours.
    if (!isSelected(itemIds[i]!)) continue

    let col = 0
    let row = i
    for (let j = 0; j < c; j++) {
      if (i < colStarts[j]! + colHeights[j]!) {
        col = j
        row = i - colStarts[j]!
        break
      }
    }

    const aboveIdx = row > 0 ? i - 1 : -1
    const belowIdx = row < colHeights[col]! - 1 ? i + 1 : -1

    let leftIdx = -1
    if (col > 0 && row < colHeights[col - 1]!) {
      leftIdx = colStarts[col - 1]! + row
    }
    let rightIdx = -1
    if (col < c - 1 && row < colHeights[col + 1]!) {
      rightIdx = colStarts[col + 1]! + row
    }

    const selAt = (idx: number) => idx >= 0 && idx < n && isSelected(itemIds[idx]!)
    const hovAt = (idx: number) => idx >= 0 && idx === hoveredIndex

    map.set(itemIds[i]!, {
      selectedAbove: selAt(aboveIdx),
      selectedBelow: selAt(belowIdx),
      selectedLeft: selAt(leftIdx),
      selectedRight: selAt(rightIdx),
      hoveredAbove: hovAt(aboveIdx),
      hoveredBelow: hovAt(belowIdx),
      hoveredLeft: hovAt(leftIdx),
      hoveredRight: hovAt(rightIdx),
    })
  }

  return map
}

function computeCivBlitzListNeighborMap(
  categories: CivBlitzComponentCategory[],
  options: CivBlitzCategoryOptions,
  columns: number,
  isSelected: (category: CivBlitzComponentCategory, componentId: string) => boolean,
  hoveredKey: string | null,
): Map<string, LeaderListNeighborState> {
  const map = new Map<string, LeaderListNeighborState>()
  const sectionColumns = Math.max(1, Math.min(columns, categories.length || 1))

  const selectedAt = (category: CivBlitzComponentCategory | undefined, row: number) => {
    if (!category) return false
    const componentId = options[category]?.[row]
    return componentId != null && isSelected(category, componentId)
  }
  const hoveredAt = (category: CivBlitzComponentCategory | undefined, row: number) => {
    if (!category) return false
    const componentId = options[category]?.[row]
    return componentId != null && hoveredKey === createCivBlitzEntryKey(category, componentId)
  }

  for (let sectionIndex = 0; sectionIndex < categories.length; sectionIndex++) {
    const category = categories[sectionIndex]!
    const sectionColumn = sectionIndex % sectionColumns
    const sectionRow = Math.floor(sectionIndex / sectionColumns)
    const leftCategory =
      sectionColumn > 0 && Math.floor((sectionIndex - 1) / sectionColumns) === sectionRow
        ? categories[sectionIndex - 1]
        : undefined
    const rightCategory =
      sectionColumn < sectionColumns - 1 && Math.floor((sectionIndex + 1) / sectionColumns) === sectionRow
        ? categories[sectionIndex + 1]
        : undefined

    for (let row = 0; row < (options[category] ?? []).length; row++) {
      const componentId = options[category]![row]!
      map.set(createCivBlitzEntryKey(category, componentId), {
        selectedAbove: selectedAt(category, row - 1),
        selectedBelow: selectedAt(category, row + 1),
        selectedLeft: selectedAt(leftCategory, row),
        selectedRight: selectedAt(rightCategory, row),
        hoveredAbove: hoveredAt(category, row - 1),
        hoveredBelow: hoveredAt(category, row + 1),
        hoveredLeft: hoveredAt(leftCategory, row),
        hoveredRight: hoveredAt(rightCategory, row),
      })
    }
  }

  return map
}

function MeasuredColumns(props: {
  children: JSX.Element
  class: string
  style?: JSX.CSSProperties
  civBlitz?: boolean
  onColumnsChange: (columns: number) => void
  onMouseLeave: () => void
}) {
  let element: HTMLDivElement | undefined
  onSettled(() => {
    const el = element
    if (!el?.isConnected) return
    const remPx = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
    const update = () => {
      if (!el.isConnected) return
      props.onColumnsChange(
        props.civBlitz
          ? el.clientWidth >= CIV_BLITZ_MULTI_LIST_FOUR_COLUMN_MIN_WIDTH_REM * remPx
            ? 4
            : 2
          : Math.max(1, Math.floor(el.clientWidth / (11 * remPx))),
      )
    }
    update()
    const observer = new ResizeObserver(update)
    observer.observe(el)
    return () => {
      observer.disconnect()
      props.onColumnsChange(1)
    }
  })
  return (
    <div ref={element} class={props.class} style={props.style} onMouseLeave={() => props.onMouseLeave()}>
      {props.children}
    </div>
  )
}

/** Collapsible leader grid overlay */
export function LeaderGridOverlay(props: { toggleInFooter?: boolean }) {
  const state = () => draftStore.state
  const leaderDataVersion = () => draftStore.leaderDataVersion
  const step = currentStep
  const accent = () => phaseAccent()
  const availability = createLeaderAvailability()
  const isLeaderUnavailable = (civId: string): boolean => availability.unavailable().has(civId)
  const ownSeatIndex = () => draftStore.seatIndex
  const pickSelectionSeatIndex = () => currentPickTargetSeatIndex() ?? ownSeatIndex()
  const reportAssignmentMode = () => isHiddenDraftComplete()
  const completeReviewMode = () => state()?.status === 'complete' && !reportAssignmentMode()
  const reportSeatCount = () => state()?.seats.length ?? 0
  const isReportLeaderSelected = (leaderId: string): boolean => hiddenDraftLeaderSelections().includes(leaderId)
  const isBanSelectionAvailable = (civId: string): boolean => {
    const current = state()
    return current?.availableCivIds.includes(civId) === true && !isLeaderUnavailable(civId)
  }
  const currentHydrationToken = () => {
    const current = state()
    const seatIndex = step()?.action === 'pick' ? pickSelectionSeatIndex() : ownSeatIndex()
    return current && seatIndex != null ? `${draftStore.initVersion}:${current.currentStepIndex}:${seatIndex}` : null
  }
  const [hoverTooltip, setHoverTooltip] = createSignal<HoverTooltip | null>(null)
  const [hoveredListIndex, setHoveredListIndex] = createSignal<number | null>(null)
  const [filtersOpen, setFiltersOpen] = createSignal(false)
  const [panelsDocked, setPanelsDocked] = createSignal(false)
  const [tooltipSize, setTooltipSize] = createSignal({ width: 224, height: 96 })
  const [hydratedBanPreviewToken, setHydratedBanPreviewToken] = createSignal<string | null>(null)
  const [civBlitzSelectionContextToken, setCivBlitzSelectionContextToken] = createSignal<string | null>(null)
  const [hydratedCivBlitzPreviewToken, setHydratedCivBlitzPreviewToken] = createSignal<string | null>(null)
  const [wideWangVisibleLineCount, setWideWangVisibleLineCount] = createSignal(0)
  const [civBlitzSelections, setCivBlitzSelections] = createSignal<CivBlitzPartialKit>({})
  const [civBlitzDetailComponentId, setCivBlitzDetailComponentId] = createSignal<string | null>(null)
  const sendThrottledBanPreview = throttle((civIds: string[]) => sendPreview('ban', civIds), PREVIEW_THROTTLE_MS)
  const sendThrottledPickPreview = throttle((civIds: string[]) => sendPreview('pick', civIds), PREVIEW_THROTTLE_MS)
  let suppressNextPreviewClear: 'ban' | 'pick' | null = null
  let tooltipRef: HTMLDivElement | undefined
  // The leader name tooltip follows the pointer, but shares the app-wide hover delay and single-tooltip rule.
  const [hoverTooltipOpen, setHoverTooltipOpen] = createSignal(false)
  const hoverTooltipHandle = floatingController.register(
    {
      setOpen: open => setHoverTooltipOpen(open),
      anchor: () => undefined,
      floating: () => tooltipRef,
    },
    { closeDelay: 0 },
  )
  onCleanup(() => hoverTooltipHandle.dispose())
  const visibleHoverTooltip = () => (hoverTooltipOpen() ? hoverTooltip() : null)
  let wideWangAudio: HTMLAudioElement | null = null
  let wideWangRevealTimeouts: Array<ReturnType<typeof setTimeout>> = []
  let civBlitzScrollTop = 0
  let civBlitzScrollDraftVersion = untrack(() => draftStore.initVersion)

  const clearWideWangRevealTimeouts = () => {
    for (const timeout of wideWangRevealTimeouts) clearTimeout(timeout)
    wideWangRevealTimeouts = []
  }

  const stopWideWangEasterEgg = () => {
    clearWideWangRevealTimeouts()
    if (wideWangAudio) {
      wideWangAudio.pause()
      wideWangAudio.currentTime = 0
    }
    if (wideWangVisibleLineCount() > 0) setWideWangVisibleLineCount(0)
  }

  const startWideWangEasterEgg = () => {
    stopWideWangEasterEgg()
    setWideWangVisibleLineCount(1)

    for (const [index, line] of WIDE_WANG_TRANSCRIPT.entries()) {
      if (index === 0 || line.revealDelayMs <= 0) continue
      wideWangRevealTimeouts.push(setTimeout(() => setWideWangVisibleLineCount(index + 1), line.revealDelayMs))
    }

    if (!wideWangAudio) {
      wideWangAudio = new Audio(resolveAssetUrl(WIDE_WANG_AUDIO_URL) ?? WIDE_WANG_AUDIO_URL)
      wideWangAudio.preload = 'auto'
    }

    wideWangAudio.currentTime = 0
    void wideWangAudio.play().catch(err => {
      console.error('Failed to play Wide Wang easter egg audio:', err)
    })
  }

  const syncCivBlitzScrollDraftVersion = () => {
    const initVersion = draftStore.initVersion
    if (civBlitzScrollDraftVersion === initVersion) return
    civBlitzScrollDraftVersion = initVersion
    civBlitzScrollTop = 0
  }

  const restoreCivBlitzScroll = (element: HTMLDivElement) => {
    if (!isCivBlitzDraft()) return
    syncCivBlitzScrollDraftVersion()
    if (civBlitzScrollTop <= 0) return
    queueMicrotask(() => {
      if (element.isConnected) element.scrollTop = civBlitzScrollTop
    })
  }

  const handleGridScroll = (event: Event) => {
    if (!isCivBlitzDraft()) return
    syncCivBlitzScrollDraftVersion()
    civBlitzScrollTop = (event.currentTarget as HTMLDivElement).scrollTop
  }

  const clearHoverTooltip = () => {
    hoverTooltipHandle.close()
    setHoverTooltip(null)
    setHoveredListIndex(null)
  }

  const handleSearchInput = (value: string) => {
    const wasWideWangQuery = isWideWangQuery(searchQuery())
    clearHoverTooltip()
    setSearchQuery(value)
    if (!wasWideWangQuery && isWideWangQuery(value)) startWideWangEasterEgg()
  }

  const handleClearTagFilters = () => {
    clearHoverTooltip()
    clearTagFilters()
  }

  const handleToggleTagFilter = (tag: string) => {
    clearHoverTooltip()
    toggleTagFilter(tag)
  }

  onSettled(() => () => {
    sendThrottledBanPreview.clear()
    sendThrottledPickPreview.clear()
    stopWideWangEasterEgg()
  })

  createEffect(
    () => draftStore.initVersion,
    initVersion => {
      if (civBlitzScrollDraftVersion === initVersion) return
      civBlitzScrollDraftVersion = initVersion
      civBlitzScrollTop = 0
    },
  )
  let restoreFiltersAfterCollapse = false
  let restoreDetailLeaderId: string | null = null
  let restoreSelectedLeaderId: string | null = null
  let skipNextOverlayAnimation = false

  const hasDetail = () => detailLeaderId() != null
  const hasGridDetail = () => (isCivBlitzDraft() ? civBlitzDetailComponent() != null : hasDetail())
  const showFiltersPanel = () => !isCivBlitzDraft() && filtersOpen()
  const showDockedPanels = () => panelsDocked()
  const showStackedShelf = () => !panelsDocked() && !gridExpanded()
  const showFocusPanelStrip = () => !panelsDocked() && gridExpanded() && (showFiltersPanel() || hasGridDetail())
  const showWideWangTranscript = () => !reportAssignmentMode() && !isRedDeathDraft() && wideWangVisibleLineCount() > 0
  const singleClickShowsDetail = () => panelsDocked()
  const overlayEntranceClass = () => (skipNextOverlayAnimation ? '' : 'anim-overlay-in')

  onSettled(() => {
    const viewport = window.visualViewport
    const syncPanelLayout = () => {
      const width = viewport?.width ?? window.innerWidth
      setPanelsDocked(width >= DOCKED_PANEL_MIN_WIDTH)
    }

    syncPanelLayout()
    window.addEventListener('resize', syncPanelLayout)
    viewport?.addEventListener('resize', syncPanelLayout)

    return () => {
      window.removeEventListener('resize', syncPanelLayout)
      viewport?.removeEventListener('resize', syncPanelLayout)
    }
  })

  const tooltipPosition = createMemo<TooltipPosition>(() => {
    const tooltip = hoverTooltip()
    if (!tooltip) return { left: 0, top: 0 }
    const size = tooltipSize()
    return resolveTooltipPosition(tooltip.x, tooltip.y, size.width, size.height)
  })

  const allLeaders = createMemo(() => getLeaders(leaderDataVersion()))
  const leaderById = createMemo(() => new Map(allLeaders().map(leader => [leader.id, leader])))
  const civBlitzComponentMap = createMemo(
    () =>
      getCivBlitzRegistry(leaderDataVersion(), { excludeBbgExpanded: state()?.civBlitz?.excludeBbgExpanded !== false })
        .componentMap,
  )
  const allEntries = createMemo(() => (isRedDeathDraft() ? factions : allLeaders()))
  const filterTagOptions = createMemo(() => getFilterTagOptions(allLeaders()))

  createEffect(
    () => !canOpenLeaderGrid() && !reportAssignmentMode() && !completeReviewMode() && gridOpen(),
    close => {
      if (close) setGridOpen(false)
    },
  )

  createEffect(currentHydrationToken, (token, previous) => {
    if (previous !== undefined && token !== previous) setIsRandomSelected(false)
  })

  const banHydration = createMemo(() => {
    const current = state()
    const currentStep = step()
    const seatIndex = ownSeatIndex()
    const hydrationToken =
      current && seatIndex != null ? `${draftStore.initVersion}:${current.currentStepIndex}:${seatIndex}` : null
    const local = [...banSelections()]
    return {
      active:
        !!current &&
        current.status === 'active' &&
        seatIndex != null &&
        currentStep?.action === 'ban' &&
        isMyTurn() &&
        !hasSubmitted(),
      token: hydrationToken,
      local,
      server: seatIndex == null ? [] : (draftStore.previews.bans[seatIndex] ?? []).filter(isBanSelectionAvailable),
      pruned: local.filter(isBanSelectionAvailable),
      selectionToken: banSelectionStepToken(),
      hydratedToken: hydratedBanPreviewToken(),
    }
  })
  createEffect(banHydration, ({ active, token, local, server, pruned, selectionToken, hydratedToken }) => {
    if (!active) {
      if (local.length > 0) setBanSelections([])
      if (selectionToken !== null) setBanSelectionStepToken(null)
      if (hydratedToken !== null) setHydratedBanPreviewToken(null)
      return
    }
    if (selectionToken !== token) {
      if (!sameCivIdList(local, server)) {
        setBanSelections(server)
      }
      setBanSelectionStepToken(token)
      setHydratedBanPreviewToken(server.length > 0 ? token : null)
      return
    }
    if (!sameCivIdList(local, pruned)) {
      setBanSelections(pruned)
      clearHoverTooltip()
      return
    }

    if (pruned.length > 0 && hydratedToken !== token) setHydratedBanPreviewToken(token)
    if (pruned.length === 0 && server.length > 0 && hydratedToken !== token) {
      setBanSelections(server)
      setHydratedBanPreviewToken(token)
    }
  })

  const pickHydration = createMemo(() => {
    const current = state()
    const currentStep = step()
    const seatIndex = currentStep?.action === 'pick' ? pickSelectionSeatIndex() : ownSeatIndex()
    const hydrationToken =
      current && seatIndex != null ? `${draftStore.initVersion}:${current.currentStepIndex}:${seatIndex}` : null

    const available = new Set(current?.availableCivIds ?? [])
    if (allowsDuplicateDraftPicks(current)) for (const pick of current?.picks ?? []) available.add(pick.civId)
    const canKeepPick = (civId: string) => available.has(civId) && !isLeaderUnavailable(civId)
    const local = [...pickSelections()]
    return {
      active:
        !!current &&
        current.status === 'active' &&
        seatIndex != null &&
        (currentStep?.action === 'ban'
          ? canSendPickPreview()
          : currentStep?.action === 'pick' && !currentStep.reveal && !currentStep.civBlitz && !hasSubmitted()) &&
        !current.picks.some(pick => pick.seatIndex === seatIndex),
      token: hydrationToken,
      seatIndex,
      local,
      pruned: local.filter(canKeepPick),
      server: seatIndex == null ? [] : (draftStore.previews.picks[seatIndex] ?? []).filter(canKeepPick),
      hydratedToken: hydratedPickPreviewToken(),
    }
  })
  createEffect(pickHydration, ({ active, token, seatIndex, local, pruned, server, hydratedToken }) => {
    if (!active) {
      if (local.length > 0) setPickSelections([])
      if (hydratedToken !== null) setHydratedPickPreviewToken(null)
      return
    }
    if (!sameCivIdList(local, pruned)) {
      setPickSelections(pruned)
      return
    }
    const seatContextChanged = parseHydrationSeatIndex(hydratedToken) !== seatIndex
    if (seatContextChanged) {
      setPickSelections(server)
      if (token) setHydratedPickPreviewToken(token)
      return
    }
    if (local.length === 0 && server.length > 0 && hydratedToken !== token) setPickSelections(server)
    if (hydratedToken !== token) setHydratedPickPreviewToken(token)
  })

  const previewToSend = (): { action: 'ban' | 'pick'; civIds: string[] } | null => {
    const current = state()
    const currentStep = step()
    const seatIndex = ownSeatIndex()
    if (!current || current.status !== 'active' || seatIndex == null || !currentStep) return null

    if (banHydration().active) {
      const hydration = banHydration()
      if (
        hydration.selectionToken !== hydration.token ||
        !sameCivIdList(hydration.local, hydration.pruned) ||
        (hydration.local.length === 0 && hydration.server.length > 0 && hydration.hydratedToken !== hydration.token)
      )
        return null
      return { action: 'ban', civIds: hydration.local }
    }

    if (currentStep.action === 'pick' && currentStep.civBlitz) {
      const selections = civBlitzSelections()
      const hydration = civBlitzHydration()
      if (
        !hasSubmitted() &&
        (!hydration.active ||
          hydration.contextToken !== hydration.token ||
          !sameCivBlitzKit(hydration.local, hydration.pruned) ||
          (!hasCivBlitzKitEntries(hydration.local) &&
            hasCivBlitzKitEntries(hydration.server) &&
            hydration.hydratedToken !== hydration.token))
      )
        return null
      const categories = getCivBlitzStepCategories(currentStep, seatIndex)
      const civIds =
        isMyTurn() && !hasSubmitted()
          ? categories.flatMap(category => (selections[category] ? [selections[category]!] : []))
          : []
      return { action: 'pick', civIds }
    }

    const hydration = pickHydration()
    if (!hydration.active) return null
    if (hydration.seatIndex !== seatIndex) return { action: 'pick', civIds: [] }
    if (!canSendPickPreview()) return null
    if (
      parseHydrationSeatIndex(hydration.hydratedToken) !== hydration.seatIndex ||
      !sameCivIdList(hydration.local, hydration.pruned) ||
      (hydration.local.length === 0 && hydration.server.length > 0 && hydration.hydratedToken !== hydration.token)
    )
      return null
    return { action: 'pick', civIds: hydration.local }
  }
  const sendHydratedPreview = (preview: ReturnType<typeof previewToSend>) => {
    if (!preview) {
      sendThrottledBanPreview.clear()
      sendThrottledPickPreview.clear()
      return
    }
    const send = preview.action === 'ban' ? sendThrottledBanPreview : sendThrottledPickPreview
    const other = preview.action === 'ban' ? sendThrottledPickPreview : sendThrottledBanPreview
    other.clear()
    if (shouldSuppressPreviewClear(preview.action, preview.civIds)) send.clear()
    else send(preview.civIds)
  }

  const draftLeaderPoolIds = createMemo(
    () => {
      if (reportAssignmentMode()) return new Set(allEntries().map(entry => entry.id))
      if (isRedDeathDraft()) return new Set(dealtCivIds() ?? [])

      const draftState = state()
      if (!draftState) return new Set(allLeaders().map(leader => leader.id))

      return new Set([
        ...draftState.availableCivIds,
        ...draftState.bans.map(selection => selection.civId),
        ...(draftState.blindPickBans ?? []).map(selection => selection.civId),
        ...draftState.picks.map(selection => selection.civId),
      ])
    },
    {
      equals: (previous, next) => previous.size === next.size && [...previous].every(id => next.has(id)),
    },
  )

  const filteredLeaders = createMemo(() => {
    const query = isRedDeathDraft() ? '' : searchQuery().trim()
    const filters = tagFilters()
    const leaderPoolIds = draftLeaderPoolIds()
    const isRettendSearch = isRettendQuery(query)
    let result = query
      ? isRedDeathDraft()
        ? searchFactions(query)
        : isRettendSearch
          ? allLeaders().filter(leader => leader.id === RETTEND_LEADER_ID)
          : searchLeaders(query, leaderDataVersion())
      : [...allEntries()]
    result = result.filter(
      leader =>
        leaderPoolIds.has(leader.id) &&
        (isRedDeathDraft() || isRettendSearch || leaderMatchesTagFilters(leader.tags, filters)),
    )
    return result.sort((a, b) => a.name.localeCompare(b.name))
  })

  const ghostCount = createMemo(() => Math.max(0, draftLeaderPoolIds().size - filteredLeaders().length))

  createEffect(() => [searchQuery(), filteredLeaders()], clearHoverTooltip)

  const showRandomInList = () =>
    state()?.status === 'active' && !reportAssignmentMode() && !isRedDeathDraft() && !showWideWangTranscript()
  const [multiListColumns, setMultiListColumns] = createSignal(1)

  const listItemIds = createMemo(() => {
    const ids: string[] = []
    if (showRandomInList()) ids.push('__random__')
    for (const leader of filteredLeaders()) ids.push(leader.id)
    return ids
  })

  const isItemVisuallySelected = (id: string): boolean => {
    if (id === '__random__') return isRandomSelected()
    if (reportAssignmentMode()) return isReportLeaderSelected(id)
    return selectedLeader() === id || banSelections().includes(id)
  }

  const listNeighborMap = createMemo((): Map<string, LeaderListNeighborState> => {
    const viewMode = gridViewMode()
    if (viewMode === 'grid') return new Map()
    const cols = viewMode === 'multi-list' ? multiListColumns() : 1
    return computeListNeighborMap(listItemIds(), cols, isItemVisuallySelected, hoveredListIndex())
  })

  const isTagActive = (category: LeaderTagCategory, tag: string): boolean => {
    return tagFilters()[category].includes(tag)
  }

  const randomLeaderPool = createMemo(() => {
    if (isRedDeathDraft()) return []
    return filteredLeaders().filter(leader => !isLeaderUnavailable(leader.id))
  })

  const canUseRandom = () => {
    if (isRedDeathDraft()) return false
    if (state()?.status !== 'active') return false
    if (!isMyTurn() || hasSubmitted()) return false
    const s = step()
    if (!s) return false
    const needed = s.action === 'ban' ? s.count : 1
    return randomLeaderPool().length >= needed
  }

  const canConfirmPick = () => {
    if (step()?.action !== 'pick') return false
    if (isRandomSelected()) return true
    const id = selectedLeader()
    if (!id) return false
    return !isLeaderUnavailable(id)
  }

  const civBlitzCategoriesForSeat = (): CivBlitzComponentCategory[] => {
    const current = state()
    if (current?.status === 'complete' && current.civBlitz) return [...CIV_BLITZ_CATEGORIES]

    const currentStep = step()
    const seatIndex = ownSeatIndex()
    if (!currentStep?.civBlitz || seatIndex == null) return []
    return getCivBlitzStepCategories(currentStep, seatIndex)
  }

  const civBlitzOptionsForSeat = () => {
    const current = state()
    const seatIndex = ownSeatIndex()
    const options = seatIndex == null ? null : (current?.civBlitz?.optionsBySeat[seatIndex] ?? null)
    if (options) return options
    return current?.status === 'complete' && current.civBlitz ? createEmptyCivBlitzOptions() : null
  }

  const civBlitzDisplayOptionsForSeat = createMemo(() => {
    const current = state()
    const options = civBlitzOptionsForSeat()
    if (!options) return null

    const displayOptions =
      current?.status === 'complete' && current.civBlitz
        ? appendLockedCivBlitzOptions(options, current.civBlitz.lockedKits)
        : options
    return sortCivBlitzDisplayOptions(displayOptions, civBlitzComponentMap(), leaderById())
  })

  const civBlitzPickedComponentIds = createMemo(() => {
    const picked = new Set<string>()
    const lockedKits = state()?.civBlitz?.lockedKits
    if (!lockedKits) return picked

    for (const kit of Object.values(lockedKits)) {
      for (const category of CIV_BLITZ_CATEGORIES) {
        const componentId = kit[category]
        if (componentId) picked.add(componentId)
      }
    }

    return picked
  })

  function currentCivBlitzSelectionToken(): string | null {
    const current = state()
    const currentStep = step()
    const seatIndex = ownSeatIndex()
    if (!current || current.status !== 'active' || !currentStep?.civBlitz || seatIndex == null) return null
    return `${draftStore.initVersion}:${current.currentStepIndex}:${seatIndex}:${civBlitzCategoriesForSeat().join('|')}`
  }

  const civBlitzOptionIdsForSeat = createMemo(() => {
    const options = civBlitzDisplayOptionsForSeat()
    if (!options) return []
    return civBlitzCategoriesForSeat().flatMap(category => options[category] ?? [])
  })

  const civBlitzOptionEntries = createMemo(() => {
    const options = civBlitzDisplayOptionsForSeat()
    if (!options) return []
    return civBlitzCategoriesForSeat().flatMap(category =>
      (options[category] ?? []).map(componentId => ({
        key: createCivBlitzEntryKey(category, componentId),
        category,
        componentId,
      })),
    )
  })

  const civBlitzEntryIndexMap = createMemo(
    () => new Map(civBlitzOptionEntries().map((entry, index) => [entry.key, index])),
  )
  const civBlitzMultiListColumnCount = () =>
    Math.max(1, Math.min(multiListColumns() >= 4 ? 4 : 2, civBlitzCategoriesForSeat().length || 1))
  const civBlitzMultiListGridClass = () => {
    const columns = civBlitzMultiListColumnCount()
    if (columns >= 4) return 'grid-cols-4'
    if (columns === 3) return 'grid-cols-3'
    if (columns === 2) return 'grid-cols-2'
    return 'grid-cols-1'
  }

  const civBlitzListNeighborMap = createMemo((): Map<string, LeaderListNeighborState> => {
    const viewMode = gridViewMode()
    if (viewMode === 'grid') return new Map()
    const options = civBlitzDisplayOptionsForSeat()
    if (!options) return new Map()
    const hoveredIndex = hoveredListIndex()
    const cols = viewMode === 'multi-list' ? civBlitzMultiListColumnCount() : 1
    return computeCivBlitzListNeighborMap(
      civBlitzCategoriesForSeat(),
      options,
      cols,
      (category, componentId) => civBlitzSelections()[category] === componentId,
      hoveredIndex == null ? null : (civBlitzOptionEntries()[hoveredIndex]?.key ?? null),
    )
  })

  const civBlitzDetailComponent = createMemo<CivBlitzComponent | null>(() => {
    const componentId = civBlitzDetailComponentId()
    return componentId ? (civBlitzComponentMap().get(componentId) ?? null) : null
  })

  const civBlitzHeaderCount = () =>
    state()?.civBlitz?.optionCount ?? civBlitzOptionsForSeat()?.[civBlitzCategoriesForSeat()[0]!]?.length ?? 0

  const civBlitzHydration = createMemo(() => {
    const current = state()
    const currentStep = step()
    const seatIndex = ownSeatIndex()
    const options = civBlitzOptionsForSeat()
    const categories = civBlitzCategoriesForSeat()
    const local = civBlitzSelections()
    return {
      active:
        !!current &&
        !!currentStep?.civBlitz &&
        current.status === 'active' &&
        seatIndex != null &&
        !hasSubmitted() &&
        !!options &&
        categories.length > 0,
      clearDetails: !(current?.status === 'complete' && current.civBlitz),
      token: currentCivBlitzSelectionToken(),
      contextToken: civBlitzSelectionContextToken(),
      hydratedToken: hydratedCivBlitzPreviewToken(),
      detailId: civBlitzDetailComponentId(),
      local,
      pruned: options ? pruneCivBlitzKit(local, categories, options) : {},
      server:
        seatIndex != null && options
          ? buildCivBlitzPreviewKit(getPreviewPicksForSeat(seatIndex), categories, options)
          : {},
    }
  })
  createEffect(
    civBlitzHydration,
    ({ active, clearDetails, token, contextToken, hydratedToken, detailId, local, pruned, server }) => {
      const clearCivBlitzState = (clearDetails: boolean) => {
        if (hasCivBlitzKitEntries(local)) setCivBlitzSelections({})
        if (contextToken !== null) setCivBlitzSelectionContextToken(null)
        if (hydratedToken !== null) setHydratedCivBlitzPreviewToken(null)
        if (clearDetails && detailId != null) setCivBlitzDetailComponentId(null)
      }

      if (!active) {
        clearCivBlitzState(clearDetails)
        return
      }

      if (contextToken !== token) {
        if (!sameCivBlitzKit(local, server)) setCivBlitzSelections(server)
        setCivBlitzSelectionContextToken(token)
        setHydratedCivBlitzPreviewToken(hasCivBlitzKitEntries(server) ? token : null)
        return
      }

      if (!sameCivBlitzKit(local, pruned)) {
        setCivBlitzSelections(pruned)
        return
      }

      if (!hasCivBlitzKitEntries(local) && hasCivBlitzKitEntries(server) && hydratedToken !== token) {
        setCivBlitzSelections(server)
        setHydratedCivBlitzPreviewToken(token)
      }
    },
  )

  createEffect(
    () => Boolean(civBlitzDetailComponentId() && !civBlitzOptionIdsForSeat().includes(civBlitzDetailComponentId()!)),
    invalid => {
      if (invalid) setCivBlitzDetailComponentId(null)
    },
  )

  const canConfirmCivBlitz = () => {
    if (!step()?.civBlitz || hasSubmitted()) return false
    const options = civBlitzOptionsForSeat()
    if (!options) return false
    const selections = civBlitzSelections()
    return civBlitzCategoriesForSeat().every(
      category => !!selections[category] && options[category].includes(selections[category]!),
    )
  }
  const civBlitzSelectedCategoryCount = createMemo(() => {
    const selections = civBlitzSelections()
    return civBlitzCategoriesForSeat().filter(category => selections[category]).length
  })

  const handleCivBlitzSelect = (category: CivBlitzComponentCategory, componentId: string) => {
    if (state()?.status !== 'active') {
      toggleCivBlitzDetail(componentId)
      return
    }

    const wasSelected = civBlitzSelections()[category] === componentId
    const hydrationToken = currentCivBlitzSelectionToken()
    if (hydrationToken) {
      setCivBlitzSelectionContextToken(hydrationToken)
      setHydratedCivBlitzPreviewToken(hydrationToken)
    }
    setCivBlitzSelections(prev => {
      const next = { ...prev }
      if (next[category] === componentId) delete next[category]
      else next[category] = componentId
      return next
    })
    setDetailLeaderId(null)
    if (singleClickShowsDetail() && !wasSelected) setCivBlitzDetailComponentId(componentId)
  }

  const toggleCivBlitzDetail = (componentId: string) => {
    setDetailLeaderId(null)
    setCivBlitzDetailComponentId(current => (current === componentId ? null : componentId))
  }

  const handleCivBlitzHoverMove = (component: CivBlitzComponent, x: number, y: number) => {
    hoverTooltipHandle.pointerEnter()
    setHoverTooltip({
      name: component.name,
      civ: component.civilization ?? CIV_BLITZ_CATEGORY_LABELS[component.category],
      tags: [],
      x,
      y,
    })
  }

  const handleConfirmCivBlitz = () => {
    if (!canConfirmCivBlitz()) return
    sendCivBlitzSubmit(civBlitzSelections())
    setCivBlitzSelections({})
    setCivBlitzDetailComponentId(null)
    setGridOpen(false)
  }

  const renderDetailPanelContent = () =>
    isCivBlitzDraft() ? (
      <LeaderDetailPanel
        civBlitzComponent={civBlitzDetailComponent()}
        onClose={() => setCivBlitzDetailComponentId(null)}
      />
    ) : (
      <LeaderDetailPanel />
    )

  const pickConfirmLabel = () => {
    const targetSeat = currentPickTargetSeatIndex()
    const ownSeat = ownSeatIndex()
    if (targetSeat == null || ownSeat == null || targetSeat === ownSeat) return 'Confirm Pick'
    return `Pick for ${state()?.seats[targetSeat]?.displayName ?? 'teammate'}`
  }

  const canConfirmBan = () => {
    const currentStep = step()
    if (currentStep?.action !== 'ban') return false
    if (isRandomSelected()) return canUseRandom()
    const selections = banSelections()
    return selections.length === currentStep.count && selections.every(isBanSelectionAvailable)
  }

  const handleToggleRandom = () => {
    if (!canUseRandom()) return

    setDetailLeaderId(null)
    clearHoverTooltip()

    if (isRandomSelected()) {
      setIsRandomSelected(false)
      return
    }

    const hydrationToken = currentHydrationToken()
    if (step()?.action === 'ban' && hydrationToken) {
      setHydratedBanPreviewToken(hydrationToken)
    }
    if (step()?.action === 'pick' && hydrationToken) {
      setHydratedPickPreviewToken(hydrationToken)
    }

    setSelectedLeader(null)
    setBanSelections([])
    setIsRandomSelected(true)
  }

  const shouldSuppressPreviewClear = (action: 'ban' | 'pick', civIds: string[]) => {
    if (suppressNextPreviewClear !== action) return false
    if (civIds.length > 0) {
      suppressNextPreviewClear = null
      return false
    }

    suppressNextPreviewClear = null
    return true
  }

  const handleConfirmPick = () => {
    if (isRandomSelected()) {
      const pool = randomLeaderPool()
      if (pool.length === 0) return
      const randomLeader = pool[Math.floor(Math.random() * pool.length)]
      if (!randomLeader) return
      sendPick(randomLeader.id)
    } else {
      const civId = selectedLeader()
      if (!civId) return
      sendPick(civId)
    }
    suppressNextPreviewClear = 'pick'
    clearSelections()
    clearHoverTooltip()
    setFiltersOpen(false)
    setGridOpen(false)
  }

  const handleConfirmBan = () => {
    if (!canConfirmBan()) return

    if (isRandomSelected()) {
      const s = step()
      if (!s) return
      const pool = randomLeaderPool()
      if (pool.length < s.count) return
      const randomIds = pickRandomLeaderIds(pool, s.count)
      sendBan(randomIds)
    } else {
      const civIds = banSelections()
      if (civIds.length === 0) return
      sendBan(civIds)
    }
    suppressNextPreviewClear = 'ban'
    clearSelections()
    clearHoverTooltip()
    setFiltersOpen(false)
    setGridOpen(false)
  }

  const handleReportLeaderSelect = (leader: Leader) => {
    toggleHiddenDraftLeaderSelection(leader.id, reportSeatCount())
  }

  const handleBackdropClick = () => {
    if (isMyTurn() && !hasSubmitted()) return
    clearHoverTooltip()
    setFiltersOpen(false)
    setGridOpen(false)
  }

  const handleToggleFilters = () => {
    if (isRedDeathDraft()) return
    if (!panelsDocked() && gridExpanded() && !filtersOpen()) setDetailLeaderId(null)
    setFiltersOpen(prev => !prev)
  }

  const handleToggleGridExpanded = () => {
    clearHoverTooltip()
    const next = !gridExpanded()
    skipNextOverlayAnimation = true

    if (!panelsDocked()) {
      if (next) {
        restoreFiltersAfterCollapse = filtersOpen()
        restoreDetailLeaderId = detailLeaderId()
        restoreSelectedLeaderId = selectedLeader()
        setFiltersOpen(false)
        setDetailLeaderId(null)
      } else {
        if (!filtersOpen() && restoreFiltersAfterCollapse) setFiltersOpen(true)
        if (!detailLeaderId() && restoreDetailLeaderId && selectedLeader() === restoreSelectedLeaderId) {
          setDetailLeaderId(restoreDetailLeaderId)
        }

        restoreFiltersAfterCollapse = false
        restoreDetailLeaderId = null
        restoreSelectedLeaderId = null
      }
    }

    setGridExpanded(next)
    queueMicrotask(() => {
      skipNextOverlayAnimation = false
    })
  }

  const handleLeaderHoverMove = (leader: Leader, x: number, y: number) => {
    hoverTooltipHandle.pointerEnter()
    setHoverTooltip({
      name: leader.name,
      civ: leader.civilization,
      tags: leader.tags,
      x,
      y,
    })
  }

  const handleLeaderHoverLeave = () => {
    hoverTooltipHandle.pointerLeave()
    setHoverTooltip(null)
  }

  createEffect(visibleHoverTooltip, tooltip => {
    if (!tooltip) return

    const raf = requestAnimationFrame(() => {
      const rect = tooltipRef?.getBoundingClientRect()
      if (!rect) return
      const width = Math.ceil(rect.width)
      const height = Math.ceil(rect.height)
      setTooltipSize(prev => (prev.width === width && prev.height === height ? prev : { width, height }))
    })

    return () => cancelAnimationFrame(raf)
  })

  createEffect(
    () => !panelsDocked() && gridExpanded() && filtersOpen() && hasGridDetail(),
    close => {
      if (close) setFiltersOpen(false)
    },
  )

  createEffect(
    () => ({
      enabled: !reportAssignmentMode() && !isRedDeathDraft() && isWideWangQuery(searchQuery()),
      visible: wideWangVisibleLineCount() > 0,
    }),
    ({ enabled, visible }) => {
      if (enabled && !visible) startWideWangEasterEgg()
      else if (!enabled && visible) stopWideWangEasterEgg()
    },
  )

  createEffect(previewToSend, sendHydratedPreview)

  const renderFilterPanel = (className: string) => (
    <div
      class={cn(
        'grid-panel-glow border border-border rounded-lg bg-bg-subtle flex min-h-0 flex-col shadow-2xl overflow-hidden',
        className,
      )}
    >
      <div class="p-3 flex-1 overflow-y-auto">
        <div class="mb-2 flex shrink-0 gap-2 items-center justify-between">
          <span class="text-xs text-fg-muted font-semibold">Filters</span>
          <div class="flex gap-2 items-center">
            <button
              class="text-[10px] text-fg px-2.5 py-1 border border-border-hover rounded bg-bg-muted/70 transition-colors hover:border-fg-subtle hover:bg-bg disabled:opacity-40 disabled:cursor-default"
              disabled={activeTagFilterCount() === 0}
              onClick={handleClearTagFilters}
            >
              Clear all
            </button>
            <button class="text-fg-subtle cursor-pointer hover:text-fg-muted" onClick={() => setFiltersOpen(false)}>
              <div class="i-ph-x-bold text-sm" />
            </button>
          </div>
        </div>

        <div class="space-y-2">
          <For each={TAG_CATEGORY_ORDER}>
            {category => (
              <Show when={filterTagOptions()[category].length > 0}>
                <div>
                  <div class="text-[10px] text-fg-subtle tracking-widest font-semibold mb-1 uppercase">
                    {TAG_CATEGORY_LABELS[category]}
                  </div>
                  <div class="flex flex-wrap gap-1.5">
                    <For each={filterTagOptions()[category]}>
                      {option => {
                        const active = () => isTagActive(category, option.id)
                        return (
                          <FilterTagButton
                            tag={option.id}
                            active={active()}
                            onClick={() => handleToggleTagFilter(option.id)}
                          />
                        )
                      }}
                    </For>
                  </div>
                </div>
              </Show>
            )}
          </For>
        </div>
      </div>
    </div>
  )

  const renderCivBlitzListOption = (category: CivBlitzComponentCategory, componentId: string) => {
    const key = createCivBlitzEntryKey(category, componentId)
    const component = () => civBlitzComponentMap().get(componentId)
    return (
      <div onMouseEnter={() => setHoveredListIndex(civBlitzEntryIndexMap().get(key) ?? null)}>
        <CivBlitzOptionListItem
          component={component()}
          category={category}
          sourceLeaderName={leaderById().get(component()?.sourceLeaderId ?? '')?.name}
          selected={civBlitzSelections()[category] === componentId}
          picked={civBlitzPickedComponentIds().has(componentId)}
          neighborState={civBlitzListNeighborMap().get(key)}
          select={() => handleCivBlitzSelect(category, componentId)}
          openDetails={() => toggleCivBlitzDetail(componentId)}
          onHoverMove={handleCivBlitzHoverMove}
          onHoverLeave={handleLeaderHoverLeave}
        />
      </div>
    )
  }

  const renderCivBlitzListSection = (
    category: CivBlitzComponentCategory,
    componentIds: () => string[],
    stickyHeader: boolean,
  ) => (
    <section class="min-w-0">
      <div
        class={cn(
          CIV_BLITZ_SECTION_HEADER_CLASS,
          stickyHeader && 'sticky -top-1.5 z-10 -mx-1.5 px-3 pt-2.5 pb-1 bg-bg-subtle/95 backdrop-blur-sm',
        )}
        style={CIV_BLITZ_SECTION_HEADER_STYLE}
      >
        {CIV_BLITZ_CATEGORY_LABELS[category]}
      </div>
      <div class="flex flex-col">
        <For each={componentIds()}>{componentId => renderCivBlitzListOption(category, componentId)}</For>
      </div>
    </section>
  )

  const renderGridPanel = (className: string) => (
    <div
      class={cn(
        'flex flex-col max-h-full overflow-hidden rounded-lg bg-bg-subtle shadow-2xl grid-panel-glow relative z-20 border border-border',
        gridViewMode() === 'list'
          ? 'w-80 mx-auto'
          : showDockedPanels()
            ? 'w-[min(calc(100vw-32rem),68rem)] xl:w-[min(calc(100vw-36rem),68rem)] 2xl:w-[min(calc(100vw-40rem),68rem)]'
            : 'w-full',
        showDockedPanels() && filtersOpen() && 'rounded-l-none',
        showDockedPanels() && hasGridDetail() && 'rounded-r-none',
        className,
      )}
    >
      <div class="px-3 py-2 border-b border-border-subtle flex gap-2 min-w-0 items-center">
        <button
          class="text-fg-subtle shrink-0 cursor-pointer hover:text-fg-muted"
          aria-label={gridExpanded() ? 'Restore side panels' : 'Expand leader grid'}
          onClick={handleToggleGridExpanded}
        >
          <Show when={gridExpanded()} fallback={<div class="i-ph-caret-line-up-bold text-sm" />}>
            <div class="i-ph-caret-line-down-bold text-sm" />
          </Show>
        </button>

        <Show when={!isRedDeathDraft() && !isCivBlitzDraft()} fallback={<div class="flex-1" />}>
          <>
            <div class="flex-1 max-w-72 min-w-0 relative">
              <div class="i-ph-magnifying-glass-bold text-sm text-fg-subtle left-3 top-1/2 absolute -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search..."
                value={searchQuery()}
                onInput={e => handleSearchInput(e.currentTarget.value)}
                class={cn(
                  'text-sm text-fg px-3.5 py-2 !pl-8 rounded-lg w-full',
                  'bg-bg/60 border border-border',
                  'outline-none transition-all duration-150',
                  'placeholder:text-fg-subtle/60',
                  'focus:border-accent/50 focus:bg-bg/80 focus:shadow-[0_0_0_3px_var(--accent-subtle)]',
                )}
              />
            </div>

            <button
              class={cn(
                'relative inline-flex items-center justify-center rounded-lg border h-9 w-9 shrink-0 transition-all duration-150 cursor-pointer',
                filtersOpen()
                  ? 'border-accent/40 bg-accent/15 text-accent'
                  : 'border-border bg-bg/60 text-fg-muted hover:bg-bg-muted hover:border-border-hover',
              )}
              aria-label="Filters"
              onClick={handleToggleFilters}
            >
              <div class="i-ph-funnel-bold text-sm" />
              <Show when={activeTagFilterCount() > 0}>
                <span class="text-[10px] text-accent font-semibold px-1 py-0.5 rounded-full bg-bg-subtle min-w-4 translate-x-1/4 right-0 top-0 absolute -translate-y-1/4">
                  {activeTagFilterCount()}
                </span>
              </Show>
            </button>

            <Show when={activeTagFilterCount() > 0}>
              <button
                class="text-[11px] text-fg-subtle px-2 py-1 border border-border rounded cursor-pointer transition-colors hover:text-fg-muted hover:bg-bg-muted"
                onClick={handleClearTagFilters}
              >
                Clear
              </button>
            </Show>
          </>
        </Show>

        <div class="ml-auto flex shrink-0 gap-2 items-center">
          <div class="border border-border rounded flex overflow-hidden">
            <button
              class={cn(
                'px-1 py-0 transition-all duration-150 cursor-pointer',
                gridViewMode() === 'grid'
                  ? 'bg-bg-muted text-fg'
                  : 'bg-bg/60 text-fg-muted hover:text-fg-muted hover:bg-bg-muted',
              )}
              aria-pressed={gridViewMode() === 'grid' ? 'true' : 'false'}
              aria-label="Grid view"
              onClick={() => setGridViewMode('grid')}
            >
              <div class="i-ph-grid-four-bold text-xs" />
            </button>
            <button
              class={cn(
                'px-1 py-0 transition-all duration-150 cursor-pointer border-l border-border',
                gridViewMode() === 'multi-list'
                  ? 'bg-bg-muted text-fg'
                  : 'bg-bg/60 text-fg-muted hover:text-fg-muted hover:bg-bg-muted',
              )}
              aria-pressed={gridViewMode() === 'multi-list' ? 'true' : 'false'}
              aria-label="Multi-column list"
              onClick={() => setGridViewMode('multi-list')}
            >
              <div class="i-ph:grid-nine-bold text-xs" />
            </button>
            <button
              class={cn(
                'px-1 py-0 transition-all duration-150 cursor-pointer border-l border-border',
                gridViewMode() === 'list'
                  ? 'bg-bg-muted text-fg'
                  : 'bg-bg/60 text-fg-muted hover:text-fg-muted hover:bg-bg-muted',
              )}
              aria-pressed={gridViewMode() === 'list' ? 'true' : 'false'}
              aria-label="List view"
              onClick={() => setGridViewMode('list')}
            >
              <div class="i-ph-list-bullets-bold text-xs" />
            </button>
          </div>

          <div class="text-[11px] text-fg-subtle">
            <Show
              when={isCivBlitzDraft()}
              fallback={
                <>
                  {filteredLeaders().length}/{draftLeaderPoolIds().size}
                </>
              }
            >
              {civBlitzHeaderCount()}
            </Show>
          </div>

          <button
            class="text-fg-subtle cursor-pointer hover:text-fg-muted"
            onClick={() => {
              setGridOpen(false)
              setFiltersOpen(false)
              setCivBlitzDetailComponentId(null)
            }}
          >
            <div class="i-ph-x-bold text-sm" />
          </button>
        </div>
      </div>

      <div
        ref={restoreCivBlitzScroll}
        class="p-1.5 flex-1 min-h-0 relative overflow-y-auto"
        onScroll={handleGridScroll}
      >
        <Show when={showWideWangTranscript()}>
          <WideWangTranscriptBanner
            mode={gridViewMode() === 'grid' ? 'grid' : 'list'}
            visibleLineCount={wideWangVisibleLineCount()}
            canUseRandom={canUseRandom()}
            randomSelected={isRandomSelected()}
            accent={accent()}
            onRandomClick={handleToggleRandom}
          />
        </Show>

        <Show
          when={isCivBlitzDraft()}
          fallback={
            <Switch>
              <Match when={gridViewMode() === 'multi-list'}>
                <MeasuredColumns
                  onColumnsChange={setMultiListColumns}
                  class="columns-[11rem]"
                  style={{ 'column-gap': '0' }}
                  onMouseLeave={() => setHoveredListIndex(null)}
                >
                  <Show when={showRandomInList()}>
                    <div style={{ 'break-inside': 'avoid-column' }} onMouseEnter={() => setHoveredListIndex(0)}>
                      <RandomLeaderListItem
                        disabled={!canUseRandom()}
                        active={isRandomSelected()}
                        accent={accent()}
                        neighborState={listNeighborMap().get('__random__')}
                        onClick={handleToggleRandom}
                      />
                    </div>
                  </Show>
                  <For each={filteredLeaders()}>
                    {(leader, index) => (
                      <div
                        style={{ 'break-inside': 'avoid-column' }}
                        onMouseEnter={() => setHoveredListIndex(index() + (showRandomInList() ? 1 : 0))}
                      >
                        <LeaderListItem
                          leader={leader}
                          singleClickShowsDetail={!reportAssignmentMode() && singleClickShowsDetail()}
                          selected={reportAssignmentMode() && isReportLeaderSelected(leader.id)}
                          onSelect={reportAssignmentMode() ? handleReportLeaderSelect : undefined}
                          neighborState={listNeighborMap().get(leader.id)}
                          onHoverMove={handleLeaderHoverMove}
                          onHoverLeave={handleLeaderHoverLeave}
                          availability={availability}
                        />
                      </div>
                    )}
                  </For>
                </MeasuredColumns>
              </Match>
              <Match when={gridViewMode() === 'list'}>
                <div class="flex flex-col" onMouseLeave={() => setHoveredListIndex(null)}>
                  <Show when={showRandomInList()}>
                    <div onMouseEnter={() => setHoveredListIndex(0)}>
                      <RandomLeaderListItem
                        disabled={!canUseRandom()}
                        active={isRandomSelected()}
                        accent={accent()}
                        neighborState={listNeighborMap().get('__random__')}
                        onClick={handleToggleRandom}
                      />
                    </div>
                  </Show>
                  <For each={filteredLeaders()}>
                    {(leader, index) => (
                      <div onMouseEnter={() => setHoveredListIndex(index() + (showRandomInList() ? 1 : 0))}>
                        <LeaderListItem
                          leader={leader}
                          singleClickShowsDetail={!reportAssignmentMode() && singleClickShowsDetail()}
                          selected={reportAssignmentMode() && isReportLeaderSelected(leader.id)}
                          onSelect={reportAssignmentMode() ? handleReportLeaderSelect : undefined}
                          neighborState={listNeighborMap().get(leader.id)}
                          onHoverMove={handleLeaderHoverMove}
                          onHoverLeave={handleLeaderHoverLeave}
                          availability={availability}
                        />
                      </div>
                    )}
                  </For>
                </div>
              </Match>
              <Match when={gridViewMode() === 'grid'}>
                <div class="grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))]">
                  <Show when={showRandomInList()}>
                    <RandomLeaderCard
                      disabled={!canUseRandom()}
                      active={isRandomSelected()}
                      accent={accent()}
                      onClick={handleToggleRandom}
                    />
                  </Show>
                  <For each={filteredLeaders()}>
                    {leader => (
                      <LeaderCard
                        leader={leader}
                        singleClickShowsDetail={!reportAssignmentMode() && singleClickShowsDetail()}
                        selected={reportAssignmentMode() && isReportLeaderSelected(leader.id)}
                        onSelect={reportAssignmentMode() ? handleReportLeaderSelect : undefined}
                        onHoverMove={handleLeaderHoverMove}
                        onHoverLeave={handleLeaderHoverLeave}
                        availability={availability}
                      />
                    )}
                  </For>
                  <For each={Array.from({ length: ghostCount() })}>{() => <div class="aspect-square" />}</For>
                </div>
              </Match>
            </Switch>
          }
        >
          <Show
            when={civBlitzDisplayOptionsForSeat()}
            fallback={<div class="p-6 text-sm text-fg-muted text-center">Waiting for dealt CivBlitz options.</div>}
          >
            {resolvedOptions => (
              <Switch>
                <Match when={gridViewMode() === 'multi-list'}>
                  <MeasuredColumns
                    civBlitz
                    onColumnsChange={setMultiListColumns}
                    class={cn('grid gap-0', civBlitzMultiListGridClass())}
                    onMouseLeave={() => setHoveredListIndex(null)}
                  >
                    <For each={civBlitzCategoriesForSeat()}>
                      {category => renderCivBlitzListSection(category, () => resolvedOptions()[category] ?? [], false)}
                    </For>
                  </MeasuredColumns>
                </Match>
                <Match when={gridViewMode() === 'list'}>
                  <div class="flex flex-col gap-2" onMouseLeave={() => setHoveredListIndex(null)}>
                    <For each={civBlitzCategoriesForSeat()}>
                      {category => renderCivBlitzListSection(category, () => resolvedOptions()[category] ?? [], true)}
                    </For>
                  </div>
                </Match>
                <Match when={gridViewMode() === 'grid'}>
                  <div class="flex flex-col gap-2">
                    <For each={civBlitzCategoriesForSeat()}>
                      {category => (
                        <div>
                          <div class={CIV_BLITZ_SECTION_HEADER_CLASS} style={CIV_BLITZ_SECTION_HEADER_STYLE}>
                            {CIV_BLITZ_CATEGORY_LABELS[category]}
                          </div>
                          <div class="grid grid-cols-[repeat(auto-fill,minmax(4.5rem,1fr))]">
                            <For each={resolvedOptions()[category] ?? []}>
                              {componentId => {
                                const component = () => civBlitzComponentMap().get(componentId)
                                return (
                                  <CivBlitzOptionCard
                                    component={component()}
                                    category={category}
                                    sourceLeaderName={leaderById().get(component()?.sourceLeaderId ?? '')?.name}
                                    selected={civBlitzSelections()[category] === componentId}
                                    picked={civBlitzPickedComponentIds().has(componentId)}
                                    select={() => handleCivBlitzSelect(category, componentId)}
                                    openDetails={() => toggleCivBlitzDetail(componentId)}
                                    onHoverMove={handleCivBlitzHoverMove}
                                    onHoverLeave={handleLeaderHoverLeave}
                                  />
                                )
                              }}
                            </For>
                          </div>
                        </div>
                      )}
                    </For>
                  </div>
                </Match>
              </Switch>
            )}
          </Show>
        </Show>
      </div>

      <Show when={state()?.status === 'active' && isMyTurn() && !hasSubmitted()}>
        <div class="px-4 py-3 border-t border-border-subtle flex items-center justify-center">
          <Show when={isCivBlitzDraft()}>
            <button
              class={cn(
                'rounded px-4 py-1.5 text-sm font-semibold transition-colors',
                canConfirmCivBlitz()
                  ? 'bg-accent text-black cursor-pointer hover:bg-accent/80'
                  : 'bg-accent/20 text-accent/50 cursor-default',
              )}
              disabled={!canConfirmCivBlitz()}
              onClick={handleConfirmCivBlitz}
            >
              Confirm ({civBlitzSelectedCategoryCount()}/{civBlitzCategoriesForSeat().length})
            </button>
          </Show>

          <Show when={!isCivBlitzDraft() && step()?.action === 'ban'}>
            <button
              class={cn(
                'rounded px-4 py-1.5 text-sm font-semibold transition-colors',
                canConfirmBan()
                  ? 'bg-danger text-white cursor-pointer hover:bg-danger/80'
                  : 'bg-danger/20 text-danger/50 cursor-default',
              )}
              disabled={!canConfirmBan()}
              onClick={handleConfirmBan}
            >
              Confirm Bans ({isRandomSelected() ? step()!.count : banSelections().length}/{step()!.count})
            </button>
          </Show>

          <Show when={!isCivBlitzDraft() && step()?.action === 'pick'}>
            <button
              class={cn(
                'rounded px-4 py-1.5 text-sm font-semibold transition-colors',
                canConfirmPick()
                  ? 'bg-accent text-black cursor-pointer hover:bg-accent/80'
                  : 'bg-accent/20 text-accent/50 cursor-default',
              )}
              disabled={!canConfirmPick()}
              onClick={handleConfirmPick}
            >
              {pickConfirmLabel()}
            </button>
          </Show>
        </div>
      </Show>
    </div>
  )

  return (
    <Show when={gridOpen()}>
      {/* Backdrop */}
      <div class="bg-black/40 inset-0 absolute z-45" onClick={handleBackdropClick} />

      {/* Centered grid */}
      <div
        class={cn(
          'flex pointer-events-none inset-x-0 justify-center absolute z-50',
          props.toggleInFooter ? 'bottom-2' : 'bottom-14',
          gridExpanded() || showStackedShelf() ? 'items-stretch top-3' : 'items-end top-6',
        )}
      >
        <Show
          when={showStackedShelf()}
          fallback={
            <div
              class={cn(
                overlayEntranceClass(),
                'pointer-events-auto relative z-30',
                panelsDocked()
                  ? 'flex flex-col max-h-full items-center'
                  : 'h-full w-[min(calc(100vw-1rem),90rem)] sm:w-[min(calc(100vw-1.5rem),90rem)]',
                panelsDocked() && gridExpanded() && 'h-full',
              )}
            >
              <Show when={showDockedPanels() && showFiltersPanel()}>
                <div class="anim-detail-in w-56 bottom-0 right-full top-0 absolute z-10">
                  {renderFilterPanel('h-full rounded-l-lg rounded-r-none border-r-0')}
                </div>
              </Show>

              <Show when={showDockedPanels() && hasGridDetail()}>
                <div class="anim-detail-in-right w-64 bottom-0 left-full top-0 absolute z-10 2xl:w-80 xl:w-72">
                  <div class="grid-panel-glow border border-l-0 border-border rounded-r-lg bg-bg-subtle h-full shadow-2xl overflow-hidden">
                    {renderDetailPanelContent()}
                  </div>
                </div>
              </Show>

              <Show when={showFocusPanelStrip()}>
                <div class="pointer-events-none inset-0 absolute z-30 overflow-hidden">
                  <Show when={showFiltersPanel()}>
                    <div class="h-full min-h-0 w-full pointer-events-auto overflow-hidden">
                      {renderFilterPanel('h-full')}
                    </div>
                  </Show>
                  <Show when={!showFiltersPanel() && hasGridDetail()}>
                    <div class="h-full min-h-0 w-full pointer-events-auto overflow-hidden">
                      <div class="grid-panel-glow border border-border rounded-lg bg-bg-subtle h-full shadow-2xl overflow-hidden">
                        {renderDetailPanelContent()}
                      </div>
                    </div>
                  </Show>
                </div>
              </Show>

              {renderGridPanel(gridExpanded() ? 'h-full' : gridViewMode() === 'list' ? 'max-h-[60vh]' : '')}
            </div>
          }
        >
          <div
            class={cn(
              overlayEntranceClass(),
              'pointer-events-auto relative z-30 h-full w-[min(calc(100vw-1rem),90rem)] sm:w-[min(calc(100vw-1.5rem),90rem)]',
            )}
          >
            <Show when={showFiltersPanel() || hasGridDetail()}>
              <div
                class="gap-2 grid grid-cols-2 pointer-events-none inset-x-0 top-0 absolute z-30 overflow-hidden"
                style={{ height: '35%' }}
              >
                <div
                  class={cn(
                    'h-full min-h-0 overflow-hidden',
                    showFiltersPanel() ? 'pointer-events-auto' : 'pointer-events-none',
                  )}
                >
                  <Show when={showFiltersPanel()}>{renderFilterPanel('h-full')}</Show>
                </div>

                <div
                  class={cn(
                    'h-full min-h-0 overflow-hidden',
                    hasGridDetail() ? 'pointer-events-auto' : 'pointer-events-none',
                  )}
                >
                  <Show when={hasGridDetail()}>
                    <div class="grid-panel-glow border border-border rounded-lg bg-bg-subtle h-full shadow-2xl overflow-hidden">
                      {renderDetailPanelContent()}
                    </div>
                  </Show>
                </div>
              </div>
            </Show>

            <div class="flex flex-col gap-2 h-full">
              <div class="shrink-0 gap-2 grid grid-cols-2" style={{ height: '35%' }}>
                <div />
                <div />
              </div>

              <div class="flex-1 min-h-0">{renderGridPanel('h-full')}</div>
            </div>
          </div>
        </Show>
      </div>

      {/* Hover tooltip */}
      <Show when={visibleHoverTooltip()}>
        {tooltip => (
          <div
            ref={el => {
              tooltipRef = el
            }}
            role="tooltip"
            class="px-2 py-1 border border-border rounded bg-bg/95 max-w-56 pointer-events-none shadow-black/40 shadow-lg fixed z-60"
            style={{
              left: `calc(${tooltipPosition().left}px / var(--civup-ui-scale, 1))`,
              top: `calc(${tooltipPosition().top}px / var(--civup-ui-scale, 1))`,
            }}
          >
            <div class="text-xs text-fg font-semibold truncate">{tooltip().name}</div>
            <div class="text-[11px] text-fg-muted truncate">{tooltip().civ}</div>
            <Show when={tooltip().tags.length > 0}>
              <div class="mt-1 flex flex-wrap gap-1 max-w-56">
                <For each={tooltip().tags}>{tag => <TagPill tag={tag} compact />}</For>
              </div>
            </Show>
          </div>
        )}
      </Show>
    </Show>
  )
}

function CivBlitzOptionCard(props: {
  component: CivBlitzComponent | undefined
  category: CivBlitzComponentCategory
  sourceLeaderName?: string | null
  selected: boolean
  picked: boolean
  select: () => void
  openDetails: () => void
  onHoverMove: (component: CivBlitzComponent, x: number, y: number) => void
  onHoverLeave: () => void
}) {
  const imageUrl = () => props.component?.iconUrl ?? props.component?.portraitUrl ?? null
  const label = () => props.component?.name ?? 'Unknown component'
  const isCivilizationIcon = () => props.category === 'civilizationAbility' && props.component?.iconUrl != null
  const imageClass = () =>
    props.component?.iconUrl ? cn('object-contain p-1.5', isCivilizationIcon() && 'rounded-full') : 'object-cover'
  const handleHoverMove = (event: MouseEvent) => {
    if (!props.component) return
    props.onHoverMove(props.component, event.clientX, event.clientY)
  }
  const handleClick = () => {
    props.select()
  }
  const handleContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    props.onHoverLeave()
    if (props.component) props.openDetails()
  }

  return (
    <button
      aria-label={label()}
      class={cn(
        'relative aspect-square p-0.5 group focus:outline-none',
        props.component ? 'cursor-pointer' : 'cursor-default',
      )}
      disabled={!props.component}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onMouseEnter={handleHoverMove}
      onMouseMove={handleHoverMove}
      onMouseLeave={() => props.onHoverLeave?.()}
    >
      <div
        class={cn(
          'relative w-full h-full rounded-full overflow-hidden transition-all duration-150',
          'ring-2 ring-inset',

          !props.selected && 'ring-transparent',

          // Hover
          !props.selected && props.component && !props.picked && 'group-hover:ring-white/30 group-hover:brightness-115',

          // Selected pick
          props.selected && 'ring-accent shadow-[0_0_10px_var(--accent-muted)]',
          props.selected &&
            'group-hover:ring-accent group-hover:brightness-115 group-hover:shadow-[0_0_14px_var(--accent-muted)]',
        )}
      >
        <Show
          when={imageUrl()}
          fallback={
            <div
              class={cn(
                'bg-bg-subtle flex h-full w-full items-center justify-center rounded-full',
                props.picked && !props.selected && 'opacity-25',
              )}
            >
              <span class={cn('text-lg text-accent/40', CIV_BLITZ_CATEGORY_ICONS[props.category])} />
            </div>
          }
        >
          {url => (
            <img
              class={cn('h-full w-full', imageClass(), props.picked && !props.selected && 'opacity-25')}
              src={resolveAssetUrl(url()) ?? url()}
              alt={label()}
              loading="lazy"
            />
          )}
        </Show>
      </div>
    </button>
  )
}

function CivBlitzOptionListItem(props: {
  component: CivBlitzComponent | undefined
  category: CivBlitzComponentCategory
  sourceLeaderName?: string | null
  selected: boolean
  picked: boolean
  neighborState?: LeaderListNeighborState
  select: () => void
  openDetails: () => void
  onHoverMove: (component: CivBlitzComponent, x: number, y: number) => void
  onHoverLeave: () => void
}) {
  const imageUrl = () => props.component?.iconUrl ?? props.component?.portraitUrl ?? null
  const label = () => props.component?.name ?? 'Unknown component'
  const subLabel = () => props.component?.civilization ?? CIV_BLITZ_CATEGORY_LABELS[props.category]
  const isCivilizationIcon = () => props.category === 'civilizationAbility' && props.component?.iconUrl != null
  const imageClass = () =>
    props.component?.iconUrl ? cn('object-contain p-1', isCivilizationIcon() && 'rounded-full') : 'object-cover'
  const handleHoverMove = (event: MouseEvent) => {
    if (!props.component) return
    props.onHoverMove(props.component, event.clientX, event.clientY)
  }
  const handleClick = () => {
    props.select()
  }
  const handleContextMenu = (event: MouseEvent) => {
    event.preventDefault()
    props.onHoverLeave()
    if (props.component) props.openDetails()
  }

  return (
    <button
      class={cn(
        'relative flex w-full items-center gap-2 px-1.5 py-1 text-left group min-w-0 transition-all duration-150 focus:outline-none',
        props.component ? 'cursor-pointer' : 'cursor-default',
        !props.selected && props.component && !props.picked && 'hover:bg-white/6',
        props.selected && 'bg-accent/8 hover:bg-accent/14',
      )}
      style={{
        'border-radius': computeListItemBorderRadius(props.selected, props.neighborState),
        'box-shadow': computeListItemBoxShadow(props.selected, 'accent', props.neighborState),
      }}
      disabled={!props.component}
      onClick={handleClick}
      onContextMenu={handleContextMenu}
      onMouseEnter={handleHoverMove}
      onMouseMove={handleHoverMove}
      onMouseLeave={() => props.onHoverLeave?.()}
    >
      <div
        class={cn(
          'shrink-0 h-7 w-7 rounded-full bg-bg-subtle relative overflow-hidden',
          props.picked && !props.selected && 'opacity-25',
        )}
      >
        <Show
          when={imageUrl()}
          fallback={
            <span
              class={cn('absolute inset-0 m-auto h-4 w-4 text-accent/40', CIV_BLITZ_CATEGORY_ICONS[props.category])}
            />
          }
        >
          {url => (
            <img
              class={cn('h-full w-full', imageClass())}
              src={resolveAssetUrl(url()) ?? url()}
              alt={label()}
              loading="lazy"
            />
          )}
        </Show>
      </div>

      <span class="min-w-0 flex-1">
        <span
          class={cn(
            'block text-xs truncate transition-colors',
            props.selected
              ? 'text-accent group-hover:text-accent group-hover:drop-shadow-[0_0_4px_var(--accent)]'
              : props.picked
                ? 'text-fg-subtle/40'
                : 'text-fg-muted group-hover:text-fg',
          )}
        >
          {label()}
        </span>
        <span
          class={cn(
            'block text-[10px] truncate',
            props.picked && !props.selected ? 'text-fg-subtle/40' : 'text-fg-subtle',
          )}
        >
          {subLabel()}
        </span>
      </span>
    </button>
  )
}

function WideWangTranscriptBanner(props: {
  mode: 'grid' | 'list'
  visibleLineCount: number
  canUseRandom: boolean
  randomSelected: boolean
  accent: 'gold' | 'red'
  onRandomClick: () => void
}) {
  const isGrid = () => props.mode === 'grid'

  return (
    <div class={cn('mb-1.5 flex gap-2 items-start', !isGrid() && 'px-1.5 py-1')}>
      <div class={cn(isGrid() ? 'w-[4.5rem] shrink-0' : 'w-28 shrink-0')}>
        <Show
          when={isGrid()}
          fallback={
            <RandomLeaderListItem
              class="w-28"
              disabled={!props.canUseRandom}
              active={props.randomSelected}
              accent={props.accent}
              onClick={() => props.onRandomClick()}
            />
          }
        >
          <RandomLeaderCard
            class="w-full"
            disabled={!props.canUseRandom}
            active={props.randomSelected}
            accent={props.accent}
            onClick={() => props.onRandomClick()}
          />
        </Show>
      </div>

      <div class={cn('min-w-0 flex flex-1 items-center', isGrid() ? 'min-h-[4.5rem] pr-2' : 'min-h-9')}>
        <div
          class={cn(
            'flex min-w-0 max-w-full flex-col gap-1.5 text-left justify-center',
            isGrid() ? 'mx-auto w-fit' : 'flex-1',
          )}
        >
          <For each={WIDE_WANG_TRANSCRIPT}>
            {(line, index) => {
              const visible = () => props.visibleLineCount > index()
              return (
                <p
                  aria-hidden={visible() ? 'false' : 'true'}
                  class={cn(
                    'text-sm text-fg leading-relaxed font-medium',
                    visible() ? 'visible' : 'invisible',
                    visible() && index() > 0 && 'anim-fade-in',
                  )}
                >
                  {line.text}
                </p>
              )
            }}
          </For>
        </div>
      </div>
    </div>
  )
}

function RandomLeaderListItem(props: {
  class?: string
  disabled: boolean
  active: boolean
  accent: 'gold' | 'red'
  neighborState?: LeaderListNeighborState
  onClick: () => void
}) {
  const accentColor = () => (props.accent === 'red' ? 'danger' : 'accent')

  return (
    <button
      class={cn(
        'relative flex w-full items-center gap-2 px-1.5 py-1 text-left group min-w-0 transition-all duration-150',
        'focus:outline-none',
        props.disabled ? 'cursor-default' : 'cursor-pointer',

        !props.active && !props.disabled && 'hover:bg-white/6',

        !props.disabled && props.active && accentColor() === 'accent' && 'bg-accent/8 hover:bg-accent/14',
        !props.disabled && props.active && accentColor() === 'danger' && 'bg-danger/8 hover:bg-danger/14',
        props.class,
      )}
      style={{
        'border-radius': computeListItemBorderRadius(props.active && !props.disabled, props.neighborState),
        'box-shadow': computeListItemBoxShadow(props.active && !props.disabled, accentColor(), props.neighborState),
      }}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      <div
        class={cn(
          'h-7 w-7 shrink-0 rounded-full flex items-center justify-center',
          props.disabled && 'bg-bg/35 text-fg-subtle/45',
          !props.disabled && !props.active && 'bg-bg/60 text-fg-muted',
          !props.disabled && props.active && accentColor() === 'accent' && 'bg-accent/15 text-accent',
          !props.disabled && props.active && accentColor() === 'danger' && 'bg-danger/15 text-danger',
        )}
      >
        <span class="i-ph-dice-five-bold text-xs" />
      </div>
      <span
        class={cn(
          'text-xs font-semibold tracking-wide transition-colors flex-1 min-w-0',
          props.disabled && 'text-fg-subtle/45',
          !props.disabled && !props.active && 'text-fg-muted group-hover:text-fg',
          !props.disabled &&
            props.active &&
            accentColor() === 'accent' &&
            'text-accent group-hover:text-accent group-hover:drop-shadow-[0_0_4px_var(--accent)]',
          !props.disabled &&
            props.active &&
            accentColor() === 'danger' &&
            'text-danger group-hover:text-danger group-hover:drop-shadow-[0_0_4px_var(--danger)]',
        )}
      >
        Random
      </span>
    </button>
  )
}

function RandomLeaderCard(props: {
  class?: string
  disabled: boolean
  active: boolean
  accent: 'gold' | 'red'
  onClick: () => void
}) {
  const accentRing = () => (props.accent === 'red' ? 'danger' : 'accent')

  return (
    <button
      class={cn(
        props.class,
        'relative aspect-square p-0.5 group',
        'focus:outline-none',
        props.disabled ? 'cursor-default' : 'cursor-pointer',
      )}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      <div
        class={cn(
          'w-full h-full rounded-full flex flex-col items-center justify-center gap-1 transition-all duration-150',
          'ring-2 ring-inset',

          // Disabled
          props.disabled && 'bg-bg/35 text-fg-subtle/45 ring-transparent',

          // Default (not active, not disabled)
          !props.disabled && !props.active && 'bg-bg/60 text-fg-muted ring-border',
          !props.disabled &&
            !props.active &&
            'group-hover:ring-white/30 group-hover:brightness-115 group-hover:bg-bg-muted',

          // Active
          !props.disabled &&
            props.active &&
            accentRing() === 'accent' &&
            'ring-accent bg-accent/10 text-accent shadow-[0_0_10px_var(--accent-muted)]',
          !props.disabled &&
            props.active &&
            accentRing() === 'accent' &&
            'group-hover:brightness-115 group-hover:shadow-[0_0_14px_var(--accent-muted)]',

          !props.disabled &&
            props.active &&
            accentRing() === 'danger' &&
            'ring-danger bg-danger/10 text-danger shadow-[0_0_10px_var(--danger-muted)]',
          !props.disabled &&
            props.active &&
            accentRing() === 'danger' &&
            'group-hover:brightness-115 group-hover:shadow-[0_0_14px_var(--danger-muted)]',
        )}
      >
        <span class="i-ph-dice-five-bold text-base" />
        <span class="text-[10px] tracking-wide font-semibold">Random</span>
      </div>
    </button>
  )
}

function pickRandomLeaderIds(pool: Leader[], count: number): string[] {
  const mutablePool = [...pool]
  const selectedIds: string[] = []

  while (selectedIds.length < count && mutablePool.length > 0) {
    const index = Math.floor(Math.random() * mutablePool.length)
    const leader = mutablePool[index]
    if (!leader) break
    selectedIds.push(leader.id)
    mutablePool.splice(index, 1)
  }

  return selectedIds
}

function sameCivIdList(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) return false
  }
  return true
}

function TagPill(props: { tag: string; compact?: boolean; active?: boolean }) {
  const meta = () => getLeaderTagMeta(props.tag)
  const iconUrl = () =>
    resolveAssetUrl(meta().iconUrl ?? `/assets/bbg/icons/ICON_${meta().iconToken!.toUpperCase()}.webp`)

  return (
    <span
      class={cn(
        'inline-flex items-center rounded-full border font-semibold leading-none',
        props.compact ? 'gap-1 px-1.5 py-0.5 text-[11px]' : 'gap-1.5 px-2 py-1 text-[12px]',
      )}
      style={{
        'color': meta().textColor,
        'background-color': meta().bgColor,
        'border-color': meta().borderColor,
        'box-shadow': props.active ? 'inset 0 0 0 1px rgba(255, 255, 255, 0.22)' : 'none',
      }}
    >
      <Show when={meta().showIcon}>
        <img src={iconUrl()} alt={meta().label} class={cn(props.compact ? 'h-3 w-3' : 'h-3.5 w-3.5')} />
      </Show>
      <span>{meta().label}</span>
    </span>
  )
}

function FilterTagButton(props: { tag: string; active: boolean; onClick: () => void }) {
  const meta = () => getLeaderTagMeta(props.tag)
  const iconUrl = () =>
    resolveAssetUrl(meta().iconUrl ?? `/assets/bbg/icons/ICON_${meta().iconToken!.toUpperCase()}.webp`)

  return (
    <button
      class="group text-[11px] leading-none font-semibold px-2.5 py-1 border rounded inline-flex gap-1.5 cursor-pointer items-center relative overflow-hidden"
      style={{
        'color': props.active ? meta().textColor : 'var(--fg-muted)',
        'background-color': props.active ? meta().bgColor : 'rgba(143, 152, 168, 0.12)',
        'border-color': props.active ? meta().borderColor : 'rgba(143, 152, 168, 0.26)',
        'box-shadow': props.active ? 'inset 0 0 0 1px rgba(255, 255, 255, 0.12)' : 'none',
      }}
      onClick={() => props.onClick()}
    >
      <div class="bg-white/0 transition-colors inset-0 absolute group-hover:bg-white/8" />
      <Show when={meta().showIcon}>
        <img src={iconUrl()} alt={meta().label} class="h-3.5 w-3.5 relative" />
      </Show>
      <span class="relative">{meta().label}</span>
    </button>
  )
}
