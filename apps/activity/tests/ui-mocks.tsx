/** @jsxImportSource @solidjs/web */

import type { LeaderTagCategory } from '../src/client/lib/leader-tags'
import type { LobbyArrangeStrategy, LobbySnapshot, RankedRoleOptionSnapshot } from '../src/client/stores'
import type {
  CivBlitzPartialKit,
  DraftState,
  LeaderDataVersion,
  MapScriptId,
  MapTypeId,
  MapVotePosition,
  MapVoteSelection,
  RankedChoiceRound,
  RevealedMapVoteSeatBallot,
} from '@civup/game'
import { createStore, flush, untrack } from 'solid-js'
import { vi } from 'vitest'
import { getPickSeatForPlayer, inferGameMode } from '@civup/game'
import { getTagCategory } from '../src/client/lib/leader-tags'

export const storeSpies = {
  sendStart: vi.fn(() => true),
  sendLobbyReady: vi.fn(
    async (_lobbyId: string, _mode: string, _ready: boolean): Promise<boolean | { retryAfterMs: number }> => true,
  ),
  sendCancel: vi.fn(() => {}),
  sendScrub: vi.fn(() => true),
  sendRevert: vi.fn(() => true),
  sendBan: vi.fn((_civIds: string[]) => {}),
  sendPick: vi.fn((_civId: string) => {}),
  sendCivBlitzSubmit: vi.fn((_kit: CivBlitzPartialKit) => {}),
  sendPreview: vi.fn((_kind: 'ban' | 'pick', _civIds: string[]) => {}),
  sendMapVoteConfirm: vi.fn(() => true),
  sendMapVoteSelection: vi.fn((_selection: MapVoteSelection) => true),
  sendLeaderSwap: vi.fn((_seatIndex: number) => {}),
  updateDraftSteamLobbyLink: vi.fn((steamLobbyLink: string | null) => {
    setUiMockState(draft => {
      draft.steamLobbyLink = steamLobbyLink
    })
  }),
  reportMatchResult: vi.fn(
    async (
      _matchId: string,
      _reporterId: string,
      _placements: string,
      _leaderAssignments?: Record<string, string>,
    ): Promise<{ ok: boolean; held?: boolean }> => ({ ok: true }),
  ),
  scrubMatchResult: vi.fn(async () => ({ ok: true })),
  toggleFfaPlacement: vi.fn((seatIndex: number) => {
    setUiMockState(draft => {
      const existingIndex = draft.ffaPlacementOrder.indexOf(seatIndex)
      if (existingIndex >= 0) draft.ffaPlacementOrder.splice(existingIndex, 1)
      else draft.ffaPlacementOrder.push(seatIndex)
    })
  }),
  toggleTeamPlacement: vi.fn((team: number) => {
    setUiMockState(draft => {
      const existingIndex = draft.teamPlacementOrder.indexOf(team)
      if (existingIndex >= 0) draft.teamPlacementOrder.splice(existingIndex, 1)
      else draft.teamPlacementOrder.push(team)
    })
  }),
  arrangeLobbySlots: vi.fn(
    async (_mode: string, _lobbyId: string, _userId: string, _strategy: LobbyArrangeStrategy) =>
      uiMockState.arrangeLobbySlotsResult,
  ),
  cancelLobby: vi.fn(async (_mode: string, _lobbyId: string, _userId: string) => uiMockState.cancelLobbyResult),
  canFillLobbyWithTestPlayers: vi.fn(async (_mode: string) =>
    untrack(() => uiMockState.canFillLobbyWithTestPlayersResult),
  ),
  fetchLobbyRankedRoles: vi.fn(async (_mode: string, _lobbyId: string) =>
    untrack(() => uiMockState.fetchLobbyRankedRolesResult),
  ),
  fillLobbyWithTestPlayers: vi.fn(
    async (_mode: string, _lobbyId: string, _userId: string) => uiMockState.fillLobbyWithTestPlayersResult,
  ),
  placeLobbySlot: vi.fn(
    async (
      _mode: string,
      _payload: {
        lobbyId: string
        userId: string
        targetSlot: number
        playerId?: string
        displayName?: string
        avatarUrl?: string | null
      },
    ) => uiMockState.placeLobbySlotResult,
  ),
  removeLobbySlot: vi.fn(
    async (_mode: string, _payload: { lobbyId: string; userId: string; slot: number }) =>
      uiMockState.removeLobbySlotResult,
  ),
  transferLobbyHost: vi.fn(
    async (_mode: string, _payload: { lobbyId: string; userId: string; targetPlayerId: string }) =>
      uiMockState.transferLobbyHostResult,
  ),
  repeatLobbyDraft: vi.fn(
    async (_mode: string, _lobbyId: string, _userId: string) => uiMockState.repeatLobbyDraftResult,
  ),
  startLobbyDraft: vi.fn(async (_mode: string, _lobbyId: string, _userId: string) => uiMockState.startLobbyDraftResult),
  updateLobbyConfig: vi.fn(async (mode: string, lobbyId: string, _userId: string, patch: Record<string, unknown>) => {
    const result = uiMockState.updateLobbyConfigResult
    if (!result.ok) return result
    return { ok: true, lobby: { ...mockLobbySnapshotFromConfigPatch(patch), mode, id: lobbyId } }
  }),
  updateLobbyMode: vi.fn(async (_mode: string, lobbyId: string, _userId: string, nextMode: string) => {
    const result = uiMockState.updateLobbyModeResult
    if (!result.ok) return result
    return { ok: true, lobby: { ...mockLobbySnapshot(), id: lobbyId, mode: nextMode, revision: 2 } }
  }),
}

export const discordSpies = {
  openExternalLink: vi.fn(async () => ({ opened: true })),
}

export const clipboardSpies = {
  copyTextToClipboard: vi.fn(async () => true),
}

interface MockState {
  userId: string | null
  displayName: string
  avatarUrl: string | null
  isMiniView: boolean
  isMobileLayout: boolean
  isCivBlitzDraft: boolean
  isRedDeathDraft: boolean
  isSpectator: boolean
  connectionStatus: ConnectionStatus
  connectionError: string | null
  draftState: DraftState | null
  draftHostId: string | null
  draftSeatIndex: number | null
  draftLeaderDataVersion: LeaderDataVersion
  timerEndsAt: number | null
  gridOpen: boolean
  gridExpanded: boolean
  gridViewMode: 'grid' | 'multi-list' | 'list'
  resultSelectionsLocked: boolean
  selectedWinningTeam: number | null
  selectedLeaderId: string | null
  detailLeaderId: string | null
  pickSelections: string[]
  hydratedPickPreviewToken: string | null
  banSelections: string[]
  banSelectionStepToken: string | null
  isRandomSelected: boolean
  favoriteLeaderIds: string[]
  ffaPlacementOrder: number[]
  teamPlacementOrder: number[]
  hiddenDraftLeaderSelections: string[]
  canOpenLeaderGrid: boolean
  canSendPickPreview: boolean
  sendStartResult: boolean
  lobbyReady: { lobbyId: string; playerIds: string[] } | null
  mapVoteEnabled: boolean
  mapVotePhase: 'idle' | 'voting' | 'reveal' | 'done'
  mapVoteSelectedMaps: MapScriptId[]
  mapVoteTeammatePicks: Record<number, MapVoteSelection['maps']>
  mapVotePositions: Partial<Record<MapScriptId, MapVotePosition>>
  mapVoteHasConfirmed: boolean
  mapVoteConfirmedSeatIndices: number[]
  mapVoteSeatVotes: RevealedMapVoteSeatBallot[]
  mapVoteWinningType: MapTypeId | null
  mapVoteWinningScript: MapScriptId | null
  mapVoteWinningTypeCandidate: MapTypeId | null
  mapVoteWinningScriptCandidate: MapScriptId | null
  mapVoteTypeRounds: RankedChoiceRound<MapTypeId>[]
  mapVoteScriptRounds: RankedChoiceRound<MapScriptId>[]
  mapVoteVotingEndsAt: number | null
  mapVoteRevealEndsAt: number | null
  searchQuery: string
  previewPicks: Record<number, string | null>
  draftPreviewBans: Record<number, string[]>
  draftPreviewPicks: Record<number, string[]>
  steamLobbyLink: string | null
  permanentAlly: boolean
  hiddenDraft: boolean
  canSwapLeaderSeatIndices: number[]
  swapFlashSeatIndices: number[]
  swapWindowOpen: boolean
  tagFiltersState: Record<LeaderTagCategory, string[]>
  arrangeLobbySlotsResult: { ok: true } | { ok: false; error: string }
  cancelLobbyResult: { ok: true } | { ok: false; error: string }
  canFillLobbyWithTestPlayersResult: boolean
  fetchLobbyRankedRolesResult: { options: RankedRoleOptionSnapshot[] } | null
  fillLobbyWithTestPlayersResult: { ok: true; addedCount: number } | { ok: false; error: string }
  placeLobbySlotResult: { ok: true; lobby: LobbySnapshot; transferNotice: string | null } | { ok: false; error: string }
  removeLobbySlotResult: { ok: true; lobby: LobbySnapshot } | { ok: false; error: string }
  transferLobbyHostResult: { ok: true; lobby: LobbySnapshot } | { ok: false; error: string }
  repeatLobbyDraftResult:
    | { ok: true; kind: 'resume' | 'complete'; matchId: string; sessionAccessToken: string | null }
    | { ok: false; error: string }
  startLobbyDraftResult: { ok: true; matchId: string; sessionAccessToken: string | null } | { ok: false; error: string }
  updateLobbyConfigResult: { ok: true } | { ok: false; error: string }
  updateLobbyModeResult: { ok: true } | { ok: false; error: string }
}

function emptyTagFilters(): Record<LeaderTagCategory, string[]> {
  return {
    econ: [],
    win: [],
    spike: [],
    role: [],
    other: [],
  }
}

function mockLobbySnapshot(): LobbySnapshot {
  return {
    id: 'lobby-1',
    revision: 1,
    mode: 'ffa',
    hostId: 'host-1',
    status: 'open',
    steamLobbyLink: 'steam://joinlobby/289070/example',
    minRole: null,
    maxRole: null,
    lastArrange: null,
    entries: [],
    minPlayers: 2,
    targetSize: 4,
    draftConfig: {
      banTimerSeconds: 60,
      pickTimerSeconds: 90,
      leaderPoolSize: 12,
      leaderDataVersion: 'live',
      mapVoteEnabled: false,
      blindBans: true,
      blindPicks: false,
      simultaneousPick: false,
      redDeath: false,
      permanentAlly: true,
      dealOptionsSize: null,
      civBlitz: false,
      civBlitzOptionCount: 4,
      civBlitzExcludeBbgExpanded: true,
      randomDraft: false,
      hiddenDraft: false,
      duplicateFactions: false,
    },
    serverDefaults: {
      banTimerSeconds: 60,
      pickTimerSeconds: 90,
    },
  }
}

function mockLobbySnapshotFromConfigPatch(patch: Record<string, unknown>): LobbySnapshot {
  const snapshot = mockLobbySnapshot()
  return {
    ...snapshot,
    revision: snapshot.revision + 1,
    steamLobbyLink:
      typeof patch.steamLobbyLink === 'string' || patch.steamLobbyLink === null
        ? patch.steamLobbyLink
        : snapshot.steamLobbyLink,
    minRole:
      patch.minRole === null || typeof patch.minRole === 'string'
        ? (patch.minRole as LobbySnapshot['minRole'])
        : snapshot.minRole,
    maxRole:
      patch.maxRole === null || typeof patch.maxRole === 'string'
        ? (patch.maxRole as LobbySnapshot['maxRole'])
        : snapshot.maxRole,
    targetSize: typeof patch.targetSize === 'number' ? patch.targetSize : snapshot.targetSize,
    draftConfig: {
      ...snapshot.draftConfig,
      banTimerSeconds:
        typeof patch.banTimerSeconds === 'number' || patch.banTimerSeconds === null
          ? patch.banTimerSeconds
          : snapshot.draftConfig.banTimerSeconds,
      pickTimerSeconds:
        typeof patch.pickTimerSeconds === 'number' || patch.pickTimerSeconds === null
          ? patch.pickTimerSeconds
          : snapshot.draftConfig.pickTimerSeconds,
      leaderPoolSize:
        typeof patch.leaderPoolSize === 'number' || patch.leaderPoolSize === null
          ? patch.leaderPoolSize
          : snapshot.draftConfig.leaderPoolSize,
      leaderDataVersion:
        patch.leaderDataVersion === 'beta' || patch.leaderDataVersion === 'live'
          ? patch.leaderDataVersion
          : snapshot.draftConfig.leaderDataVersion,
      mapVoteEnabled:
        typeof patch.mapVoteEnabled === 'boolean' ? patch.mapVoteEnabled : snapshot.draftConfig.mapVoteEnabled,
      banCount: typeof patch.banCount === 'number' ? patch.banCount : snapshot.draftConfig.banCount,
      blindBans: typeof patch.blindBans === 'boolean' ? patch.blindBans : snapshot.draftConfig.blindBans,
      blindPicks: typeof patch.blindPicks === 'boolean' ? patch.blindPicks : snapshot.draftConfig.blindPicks,
      simultaneousPick:
        typeof patch.simultaneousPick === 'boolean' ? patch.simultaneousPick : snapshot.draftConfig.simultaneousPick,
      permanentAlly:
        typeof patch.permanentAlly === 'boolean' ? patch.permanentAlly : snapshot.draftConfig.permanentAlly,
      redDeath: typeof patch.redDeath === 'boolean' ? patch.redDeath : snapshot.draftConfig.redDeath,
      dealOptionsSize:
        typeof patch.dealOptionsSize === 'number' || patch.dealOptionsSize === null
          ? patch.dealOptionsSize
          : snapshot.draftConfig.dealOptionsSize,
      civBlitz: typeof patch.civBlitz === 'boolean' ? patch.civBlitz : snapshot.draftConfig.civBlitz,
      civBlitzOptionCount:
        typeof patch.civBlitzOptionCount === 'number' || patch.civBlitzOptionCount === null
          ? patch.civBlitzOptionCount
          : snapshot.draftConfig.civBlitzOptionCount,
      civBlitzExcludeBbgExpanded:
        typeof patch.civBlitzExcludeBbgExpanded === 'boolean'
          ? patch.civBlitzExcludeBbgExpanded
          : snapshot.draftConfig.civBlitzExcludeBbgExpanded,
      randomDraft: typeof patch.randomDraft === 'boolean' ? patch.randomDraft : snapshot.draftConfig.randomDraft,
      hiddenDraft: typeof patch.hiddenDraft === 'boolean' ? patch.hiddenDraft : snapshot.draftConfig.hiddenDraft,
      duplicateFactions:
        typeof patch.duplicateFactions === 'boolean' ? patch.duplicateFactions : snapshot.draftConfig.duplicateFactions,
      closed: typeof patch.closed === 'boolean' ? patch.closed : snapshot.draftConfig.closed,
    },
  }
}

function defaults(): MockState {
  return {
    userId: 'host-1',
    displayName: 'Host Player',
    avatarUrl: null,
    isMiniView: false,
    isMobileLayout: false,
    isCivBlitzDraft: false,
    isRedDeathDraft: false,
    isSpectator: false,
    connectionStatus: 'connected',
    connectionError: null,
    draftState: null,
    draftHostId: 'host-1',
    draftSeatIndex: 0,
    draftLeaderDataVersion: 'live',
    timerEndsAt: null,
    gridOpen: false,
    gridExpanded: false,
    gridViewMode: 'grid',
    resultSelectionsLocked: false,
    selectedWinningTeam: null,
    selectedLeaderId: null,
    detailLeaderId: null,
    pickSelections: [],
    hydratedPickPreviewToken: null,
    banSelections: [],
    banSelectionStepToken: null,
    isRandomSelected: false,
    favoriteLeaderIds: [],
    ffaPlacementOrder: [],
    teamPlacementOrder: [],
    hiddenDraftLeaderSelections: [],
    canOpenLeaderGrid: true,
    canSendPickPreview: false,
    sendStartResult: true,
    lobbyReady: null,
    mapVoteEnabled: true,
    mapVotePhase: 'idle',
    mapVoteSelectedMaps: [],
    mapVoteTeammatePicks: {},
    mapVotePositions: {},
    mapVoteHasConfirmed: false,
    mapVoteConfirmedSeatIndices: [],
    mapVoteSeatVotes: [],
    mapVoteWinningType: null,
    mapVoteWinningScript: null,
    mapVoteWinningTypeCandidate: null,
    mapVoteWinningScriptCandidate: null,
    mapVoteTypeRounds: [],
    mapVoteScriptRounds: [],
    mapVoteVotingEndsAt: null,
    mapVoteRevealEndsAt: null,
    searchQuery: '',
    previewPicks: {},
    draftPreviewBans: {},
    draftPreviewPicks: {},
    steamLobbyLink: null,
    permanentAlly: false,
    hiddenDraft: false,
    canSwapLeaderSeatIndices: [],
    swapFlashSeatIndices: [],
    swapWindowOpen: false,
    tagFiltersState: emptyTagFilters(),
    arrangeLobbySlotsResult: { ok: true },
    cancelLobbyResult: { ok: true },
    canFillLobbyWithTestPlayersResult: false,
    fetchLobbyRankedRolesResult: null,
    fillLobbyWithTestPlayersResult: { ok: true, addedCount: 0 },
    placeLobbySlotResult: { ok: true, lobby: mockLobbySnapshot(), transferNotice: null },
    removeLobbySlotResult: { ok: true, lobby: mockLobbySnapshot() },
    transferLobbyHostResult: { ok: true, lobby: mockLobbySnapshot() },
    repeatLobbyDraftResult: { ok: true, kind: 'complete', matchId: 'match-1', sessionAccessToken: 'session-token' },
    startLobbyDraftResult: { ok: true, matchId: 'match-1', sessionAccessToken: 'session-token' },
    updateLobbyConfigResult: { ok: true },
    updateLobbyModeResult: { ok: true },
  }
}

const [mockStore, setUiMockState] = createStore(defaults())

// Preserve the suites' concise top-level fixture assignments. These are
// explicit draft-setter updates, not mutable store proxies. Mocked app actions
// below use the staged setter directly, just like the real stores.
export const uiMockState = Object.defineProperties(
  {} as MockState,
  Object.fromEntries(
    Object.keys(defaults()).map(key => [
      key,
      {
        enumerable: true,
        get: () => mockStore[key as keyof MockState],
        set: (value: unknown) =>
          updateUiMocks(draft => {
            Reflect.set(draft, key, value)
          }),
      },
    ]),
  ),
)

export function updateUiMocks(update: (draft: MockState) => void) {
  flush(() => setUiMockState(update))
}

export function resetUiMocks() {
  updateUiMocks(draft => Object.assign(draft, defaults()))
  for (const spy of Object.values(discordSpies)) spy.mockReset()
  for (const spy of Object.values(clipboardSpies)) spy.mockReset()
  for (const spy of Object.values(storeSpies)) spy.mockReset()
  storeSpies.sendStart.mockImplementation(() => untrack(() => uiMockState.sendStartResult))
  storeSpies.sendLobbyReady.mockImplementation(async (lobbyId, _mode, ready) => {
    const playerId = untrack(() => uiMockState.userId)!
    const current = untrack(() => uiMockState.lobbyReady)
    const playerIds = current?.lobbyId === lobbyId ? current.playerIds.filter(id => id !== playerId) : []
    uiMockState.lobbyReady = { lobbyId, playerIds: ready ? [...playerIds, playerId] : playerIds }
    return true
  })
  storeSpies.sendScrub.mockImplementation(() => true)
  storeSpies.sendRevert.mockImplementation(() => true)
}

function currentStep() {
  const state = uiMockState.draftState
  if (!state || state.status !== 'active') return null
  return state.steps[state.currentStepIndex] ?? null
}

function currentPickTargetSeatIndex() {
  const state = uiMockState.draftState
  const seatIndex = uiMockState.draftSeatIndex
  if (!state || seatIndex == null) return null
  return getPickSeatForPlayer(state, seatIndex)
}

function isMyOwnPickTurn() {
  const step = currentStep()
  const seatIndex = uiMockState.draftSeatIndex
  const targetSeatIndex = currentPickTargetSeatIndex()
  return Boolean(
    step?.action === 'pick' && seatIndex != null && targetSeatIndex != null && targetSeatIndex === seatIndex,
  )
}

function isMyTurn() {
  const state = uiMockState.draftState
  const step = currentStep()
  const seatIndex = uiMockState.draftSeatIndex
  if (!state || !step || seatIndex == null) return false
  if (step.action === 'pick') return currentPickTargetSeatIndex() != null
  if (step.seats === 'all') return true
  return step.seats.includes(seatIndex)
}

function hasSubmitted() {
  const state = uiMockState.draftState
  const seatIndex = uiMockState.draftSeatIndex
  if (!state || seatIndex == null) return false
  const step = currentStep()
  if (!step) return false

  const targetSeatIndex = step.action === 'pick' ? (currentPickTargetSeatIndex() ?? seatIndex) : seatIndex

  return (state.submissions[targetSeatIndex]?.length ?? 0) >= step.count
}

function phaseLabel() {
  const state = uiMockState.draftState
  if (!state) return 'Draft'
  if (state.status === 'waiting') return 'Draft Setup'
  if (state.status === 'complete') return 'Draft Complete'
  if (state.status === 'cancelled') return 'Draft Cancelled'
  return currentStep()?.action === 'ban' ? 'Ban Phase' : 'Pick Phase'
}

function phaseAccent() {
  return currentStep()?.action === 'ban' ? 'red' : 'gold'
}

function phaseAccentColor() {
  return phaseAccent() === 'red' ? 'var(--danger)' : 'var(--accent)'
}

function setPickSelections(next: string[]) {
  setUiMockState(draft => {
    draft.pickSelections = [...next]
    draft.selectedLeaderId = next[0] ?? null
  })
}

function clearSelections() {
  setPickSelections([])
  setUiMockState(draft => {
    draft.hydratedPickPreviewToken = null
    draft.banSelections = []
    draft.banSelectionStepToken = null
    draft.isRandomSelected = false
    draft.searchQuery = ''
    draft.tagFiltersState = emptyTagFilters()
    draft.detailLeaderId = null
    draft.selectedWinningTeam = null
    draft.ffaPlacementOrder = []
    draft.teamPlacementOrder = []
    draft.hiddenDraftLeaderSelections = []
  })
}

function clearHiddenDraftLeaderSelections() {
  setUiMockState(draft => {
    draft.hiddenDraftLeaderSelections = []
  })
}

function toggleHiddenDraftLeaderSelection(leaderId: string) {
  setUiMockState(draft => {
    draft.hiddenDraftLeaderSelections = draft.hiddenDraftLeaderSelections.includes(leaderId)
      ? draft.hiddenDraftLeaderSelections.filter(current => current !== leaderId)
      : [...draft.hiddenDraftLeaderSelections, leaderId]
  })
}

function phaseHeaderBg() {
  return 'bg-bg-subtle'
}

function currentStepDuration() {
  return currentStep()?.timer ?? 0
}

function getSeatMapVote(seatIndex: number) {
  return uiMockState.mapVoteSeatVotes.find(vote => vote.seatIndex === seatIndex) ?? null
}

function isMapVotePhase() {
  return uiMockState.mapVotePhase === 'voting' || uiMockState.mapVotePhase === 'reveal'
}

function isHiddenDraftMode() {
  const state = uiMockState.draftState
  return uiMockState.hiddenDraft || (state?.status === 'complete' && !state.civBlitz && state.picks.length === 0)
}

function isHiddenDraftComplete() {
  return uiMockState.draftState?.status === 'complete' && isHiddenDraftMode()
}

function toggleRankedChoice<T extends string>(current: readonly T[], next: T, max: number): T[] {
  const existingIndex = current.indexOf(next)
  if (existingIndex >= 0) return current.filter(value => value !== next)
  if (current.length >= max) return [...current]
  return [...current, next]
}

function mapVotePicks() {
  return uiMockState.mapVoteSelectedMaps.map(map => ({
    map,
    position: uiMockState.mapVotePositions[map] ?? 'standard',
  }))
}

function mapVoteReadyToConfirm() {
  return (
    uiMockState.mapVotePhase === 'voting' &&
    uiMockState.draftSeatIndex != null &&
    uiMockState.mapVoteSelectedMaps.length > 0 &&
    !uiMockState.mapVoteHasConfirmed
  )
}

function startMapVote(_matchId: string) {
  if (uiMockState.mapVotePhase !== 'idle') return
  resetMapVote()
  setUiMockState(draft => {
    draft.mapVotePhase = 'voting'
    draft.mapVoteVotingEndsAt = Date.now() + 90_000
  })
}

function confirmMapVote() {
  if (!mapVoteReadyToConfirm()) return false
  setUiMockState(draft => {
    draft.mapVoteHasConfirmed = true
    if (draft.draftSeatIndex != null && !draft.mapVoteConfirmedSeatIndices.includes(draft.draftSeatIndex)) {
      draft.mapVoteConfirmedSeatIndices = [...draft.mapVoteConfirmedSeatIndices, draft.draftSeatIndex].sort(
        (left, right) => left - right,
      )
    }
  })
  return storeSpies.sendMapVoteConfirm()
}

function finishMapVote() {
  if (uiMockState.mapVotePhase !== 'reveal') return
  setUiMockState(draft => {
    draft.mapVotePhase = 'done'
    draft.mapVoteVotingEndsAt = null
    draft.mapVoteRevealEndsAt = null
  })
}

function resetMapVote() {
  setUiMockState(draft => {
    draft.mapVotePhase = 'idle'
    draft.mapVoteSelectedMaps = []
    draft.mapVotePositions = {}
    draft.mapVoteHasConfirmed = false
    draft.mapVoteConfirmedSeatIndices = []
    draft.mapVoteSeatVotes = []
    draft.mapVoteWinningType = null
    draft.mapVoteWinningScript = null
    draft.mapVoteWinningTypeCandidate = null
    draft.mapVoteWinningScriptCandidate = null
    draft.mapVoteTypeRounds = []
    draft.mapVoteScriptRounds = []
    draft.mapVoteVotingEndsAt = null
    draft.mapVoteRevealEndsAt = null
  })
}

// Each UI suite imports this helper before dynamically importing components.
// doMock registers these factories after state initialization, without hoisting
// mutable Solid state or leaking these module replacements to real-store suites.
vi.doMock('~/client/discord', () => ({
  getDiscordSdk: () => ({
    commands: {
      openExternalLink: (...args: Parameters<typeof discordSpies.openExternalLink>) =>
        discordSpies.openExternalLink(...args),
    },
  }),
}))

vi.doMock('~/client/lib/clipboard', () => ({
  copyTextToClipboard: (...args: Parameters<typeof clipboardSpies.copyTextToClipboard>) =>
    clipboardSpies.copyTextToClipboard(...args),
}))

vi.doMock('~/client/stores', () => ({
  BLIND_PICK_SUBMISSION_PLACEHOLDER: '__blind__',
  MAP_VOTE_REVEAL_DURATION_SECONDS: 10,
  MAP_VOTE_VOTING_DURATION_SECONDS: 90,
  activeTagFilterCount: () =>
    Object.values(uiMockState.tagFiltersState).reduce((count, tags) => count + tags.length, 0),
  arrangeLobbySlots: (...args: Parameters<typeof storeSpies.arrangeLobbySlots>) =>
    storeSpies.arrangeLobbySlots(...args),
  banSelectionStepToken: () => uiMockState.banSelectionStepToken,
  banSelections: () => uiMockState.banSelections,
  clearLeaderFavorites: () =>
    setUiMockState(draft => {
      draft.favoriteLeaderIds = []
    }),
  clearHiddenDraftLeaderSelections,
  clearWinningTeam: () =>
    setUiMockState(draft => {
      draft.selectedWinningTeam = null
    }),
  cancelLobby: (...args: Parameters<typeof storeSpies.cancelLobby>) => storeSpies.cancelLobby(...args),
  canFillLobbyWithTestPlayers: (...args: Parameters<typeof storeSpies.canFillLobbyWithTestPlayers>) =>
    storeSpies.canFillLobbyWithTestPlayers(...args),
  canSwapLeadersWith: (seatIndex: number) => uiMockState.canSwapLeaderSeatIndices.includes(seatIndex),
  canSendPickPreview: () => uiMockState.canSendPickPreview,
  avatarUrl: () => uiMockState.avatarUrl,
  canOpenLeaderGrid: () => uiMockState.canOpenLeaderGrid,
  clearSelections,
  clearTagFilters: () =>
    setUiMockState(draft => {
      draft.tagFiltersState = emptyTagFilters()
    }),
  clearFfaPlacements: () =>
    setUiMockState(draft => {
      draft.ffaPlacementOrder = []
    }),
  clearResultSelections: () => {
    setUiMockState(draft => {
      draft.selectedWinningTeam = null
      draft.ffaPlacementOrder = []
      draft.teamPlacementOrder = []
    })
  },
  connectionError: () => uiMockState.connectionError,
  connectionStatus: () => uiMockState.connectionStatus,
  currentPickTargetSeatIndex,
  currentStep,
  currentStepDuration,
  dealtCivIds: () => [],
  detailLeaderId: () => uiMockState.detailLeaderId,
  displayName: () => uiMockState.displayName,
  draftNow: (localNow = Date.now()) => localNow,
  draftStore: {
    get state() {
      return uiMockState.draftState
    },
    get hostId() {
      return uiMockState.draftHostId
    },
    get seatIndex() {
      return uiMockState.draftSeatIndex
    },
    get timerEndsAt() {
      return uiMockState.timerEndsAt
    },
    get leaderDataVersion() {
      return uiMockState.draftLeaderDataVersion
    },
    get mapVote() {
      const hasResult = uiMockState.mapVoteWinningType != null && uiMockState.mapVoteWinningScript != null
      return {
        teammatePicks: uiMockState.mapVoteTeammatePicks,
        endsAt:
          uiMockState.mapVotePhase === 'voting'
            ? uiMockState.mapVoteVotingEndsAt
            : uiMockState.mapVotePhase === 'reveal'
              ? uiMockState.mapVoteRevealEndsAt
              : null,
        result: hasResult
          ? {
              mapType: uiMockState.mapVoteWinningType!,
              mapScript: uiMockState.mapVoteWinningScript!,
              winningSeatCount: 0,
              seed: 'mock-seed',
              mapTypeWinner: uiMockState.mapVoteWinningTypeCandidate ?? uiMockState.mapVoteWinningType!,
              mapScriptWinner: uiMockState.mapVoteWinningScriptCandidate ?? uiMockState.mapVoteWinningScript!,
              mapTypeRounds: uiMockState.mapVoteTypeRounds,
              mapScriptRounds: uiMockState.mapVoteScriptRounds,
              resolvedRandomMapType: null,
              resolvedRandomMapScript: null,
            }
          : null,
      }
    },
    get previews() {
      return {
        bans: uiMockState.draftPreviewBans,
        picks: uiMockState.draftPreviewPicks,
      }
    },
    get steamLobbyLink() {
      return uiMockState.steamLobbyLink ?? mockLobbySnapshot().steamLobbyLink
    },
    get permanentAlly() {
      return uiMockState.permanentAlly
    },
    get hiddenDraft() {
      return uiMockState.hiddenDraft
    },
    get swapState() {
      return uiMockState.swapWindowOpen ? { completedSwaps: [] } : null
    },
    initVersion: 1,
  },
  favoriteLeaderIds: () => uiMockState.favoriteLeaderIds,
  fetchLobbyRankedRoles: (...args: Parameters<typeof storeSpies.fetchLobbyRankedRoles>) =>
    storeSpies.fetchLobbyRankedRoles(...args),
  ffaPlacementOrder: () => uiMockState.ffaPlacementOrder,
  fillLobbyWithTestPlayers: (...args: Parameters<typeof storeSpies.fillLobbyWithTestPlayers>) =>
    storeSpies.fillLobbyWithTestPlayers(...args),
  finishMapVote,
  getSeatMapVote,
  getOptimisticSeatPick: () => null,
  getPreviewPickForSeat: (seatIndex: number) => uiMockState.previewPicks[seatIndex] ?? null,
  getPreviewPicksForSeat: (seatIndex: number) =>
    uiMockState.draftPreviewPicks[seatIndex] ??
    (uiMockState.previewPicks[seatIndex] ? [uiMockState.previewPicks[seatIndex]!] : []),
  gridOpen: () => uiMockState.gridOpen,
  gridExpanded: () => uiMockState.gridExpanded,
  gridViewMode: () => uiMockState.gridViewMode,
  hasSubmitted,
  hiddenDraftLeaderSelections: () => uiMockState.hiddenDraftLeaderSelections,
  hydratedPickPreviewToken: () => uiMockState.hydratedPickPreviewToken,
  isHiddenDraftComplete,
  isHiddenDraftMode,
  isCivBlitzDraft: () => uiMockState.isCivBlitzDraft,
  isMiniView: () => uiMockState.isMiniView,
  isMapVotePhase,
  isSeatMapVoteConfirmed: (seatIndex: number) => uiMockState.mapVoteConfirmedSeatIndices.includes(seatIndex),
  isLeaderFavorited: (leaderId: string) => uiMockState.favoriteLeaderIds.includes(leaderId),
  isMyTurn,
  isMobileLayout: () => uiMockState.isMobileLayout,
  isMyOwnPickTurn,
  isRandomSelected: () => uiMockState.isRandomSelected,
  isRedDeathDraft: () => uiMockState.isRedDeathDraft,
  isSpectator: () => uiMockState.isSpectator,
  isSwapWindowOpen: () => uiMockState.swapWindowOpen,
  mapVoteConfirmedSeatIndices: () => uiMockState.mapVoteConfirmedSeatIndices,
  mapVoteEnabled: () => uiMockState.mapVoteEnabled,
  mapVoteHasConfirmed: () => uiMockState.mapVoteHasConfirmed,
  mapVotePhase: () => uiMockState.mapVotePhase,
  mapVoteReadyToConfirm,
  mapVoteRevealEndsAt: () => uiMockState.mapVoteRevealEndsAt,
  mapVoteSeatVotes: () => uiMockState.mapVoteSeatVotes,
  mapVoteSelectedMapCount: () => uiMockState.mapVoteSelectedMaps.length,
  currentMode: () => inferGameMode(uiMockState.draftState?.formatId),
  mapVoteSelectedMaps: () => uiMockState.mapVoteSelectedMaps,
  mapVotePicks,
  getNextMapVoteSelection: (selection: MapVoteSelection) => ({
    selection,
    changed: selection.maps.some((pick, index) => pick.position !== mapVotePicks()[index]?.position),
    readyToConfirm: mapVoteReadyToConfirm(),
  }),
  mapVoteVotingEndsAt: () => uiMockState.mapVoteVotingEndsAt,
  mapVoteWinningScriptCandidate: () => uiMockState.mapVoteWinningScriptCandidate,
  mapVoteWinningScript: () => uiMockState.mapVoteWinningScript,
  mapVoteWinningTypeCandidate: () => uiMockState.mapVoteWinningTypeCandidate,
  mapVoteWinningType: () => uiMockState.mapVoteWinningType,
  phaseAccent,
  phaseAccentColor,
  phaseHeaderBg,
  phaseLabel,
  pickSelections: () => uiMockState.pickSelections,
  placeLobbySlot: (...args: Parameters<typeof storeSpies.placeLobbySlot>) => storeSpies.placeLobbySlot(...args),
  removeLobbySlot: (...args: Parameters<typeof storeSpies.removeLobbySlot>) => storeSpies.removeLobbySlot(...args),
  transferLobbyHost: (...args: Parameters<typeof storeSpies.transferLobbyHost>) =>
    storeSpies.transferLobbyHost(...args),
  repeatLobbyDraft: (...args: Parameters<typeof storeSpies.repeatLobbyDraft>) => storeSpies.repeatLobbyDraft(...args),
  reportMatchResult: (...args: Parameters<typeof storeSpies.reportMatchResult>) =>
    storeSpies.reportMatchResult(...args),
  resetMapVote,
  resultSelectionsLocked: () => uiMockState.resultSelectionsLocked,
  seatJustSwapped: (seatIndex: number) => uiMockState.swapFlashSeatIndices.includes(seatIndex),
  scrubMatchResult: (...args: Parameters<typeof storeSpies.scrubMatchResult>) => storeSpies.scrubMatchResult(...args),
  searchQuery: () => uiMockState.searchQuery,
  selectedWinningTeam: () => uiMockState.selectedWinningTeam,
  selectedLeader: () => uiMockState.selectedLeaderId,
  sendCancel: (...args: Parameters<typeof storeSpies.sendCancel>) => storeSpies.sendCancel(...args),
  sendBan: (...args: Parameters<typeof storeSpies.sendBan>) => storeSpies.sendBan(...args),
  sendCivBlitzSubmit: (...args: Parameters<typeof storeSpies.sendCivBlitzSubmit>) =>
    storeSpies.sendCivBlitzSubmit(...args),
  confirmMapVote,
  sendConfig: async () => {},
  sendMapVoteConfirm: (...args: Parameters<typeof storeSpies.sendMapVoteConfirm>) =>
    storeSpies.sendMapVoteConfirm(...args),
  sendMapVoteSelection: (selection: MapVoteSelection) => {
    setUiMockState(draft => {
      draft.mapVotePositions = Object.fromEntries(selection.maps.map(({ map, position }) => [map, position]))
    })
    return storeSpies.sendMapVoteSelection(selection)
  },
  sendPick: (...args: Parameters<typeof storeSpies.sendPick>) => storeSpies.sendPick(...args),
  sendPreview: (...args: Parameters<typeof storeSpies.sendPreview>) => storeSpies.sendPreview(...args),
  sendRevert: (...args: Parameters<typeof storeSpies.sendRevert>) => storeSpies.sendRevert(...args),
  sendScrub: (...args: Parameters<typeof storeSpies.sendScrub>) => storeSpies.sendScrub(...args),
  sendStart: (...args: Parameters<typeof storeSpies.sendStart>) => storeSpies.sendStart(...args),
  lobbyReady: () => uiMockState.lobbyReady,
  lobbyModChecks: () => null,
  sendModCheck: () => false,
  sendLobbyReady: (...args: Parameters<typeof storeSpies.sendLobbyReady>) => storeSpies.sendLobbyReady(...args),
  sendLeaderSwap: (...args: Parameters<typeof storeSpies.sendLeaderSwap>) => storeSpies.sendLeaderSwap(...args),
  setBanSelections: (next: string[]) =>
    setUiMockState(draft => {
      draft.banSelections = [...next]
    }),
  setDetailLeaderId: (leaderId: string | null) =>
    setUiMockState(draft => {
      draft.detailLeaderId = leaderId
    }),
  setIsMiniView: () => {},
  setIsMobileLayout: () => {},
  setGridExpanded: (next: boolean) =>
    setUiMockState(draft => {
      draft.gridExpanded = next
    }),
  setGridOpen: (next: boolean) =>
    setUiMockState(draft => {
      draft.gridOpen = next
    }),
  setGridViewMode: (next: 'grid' | 'multi-list' | 'list') =>
    setUiMockState(draft => {
      draft.gridViewMode = next
    }),
  setIsRandomSelected: (next: boolean) =>
    setUiMockState(draft => {
      draft.isRandomSelected = next
    }),
  setMapVoteEnabled: (next: boolean) =>
    setUiMockState(draft => {
      draft.mapVoteEnabled = next
    }),
  toggleMapVoteSelectedMap: (next: MapScriptId | null) => {
    if (
      uiMockState.mapVotePhase !== 'voting' ||
      uiMockState.mapVoteHasConfirmed ||
      uiMockState.draftSeatIndex == null ||
      next == null
    )
      return { changed: false, readyToConfirm: false }
    const currentMaps = uiMockState.mapVoteSelectedMaps
    const nextMaps = toggleRankedChoice(currentMaps, next, 3)
    if (nextMaps.join('|') === currentMaps.join('|')) return { changed: false, readyToConfirm: mapVoteReadyToConfirm() }
    setUiMockState(draft => {
      draft.mapVoteSelectedMaps = nextMaps
      delete draft.mapVotePositions[next]
    })
    storeSpies.sendMapVoteSelection({
      maps: nextMaps.map(map => ({ map, position: uiMockState.mapVotePositions[map] ?? 'standard' })),
    })
    return { changed: true, readyToConfirm: nextMaps.length > 0 }
  },
  setPickSelections,
  setHydratedPickPreviewToken: (token: string | null) =>
    setUiMockState(draft => {
      draft.hydratedPickPreviewToken = token
    }),
  setResultSelectionsLocked: (next: boolean) =>
    setUiMockState(draft => {
      draft.resultSelectionsLocked = next
    }),
  setSearchQuery: (next: string) =>
    setUiMockState(draft => {
      draft.searchQuery = next
    }),
  setSelectedLeader: (leaderId: string | null) => {
    setPickSelections(leaderId ? [leaderId] : [])
  },
  selectWinningTeam: (team: number | null) =>
    setUiMockState(draft => {
      draft.selectedWinningTeam = team
    }),
  startLobbyDraft: (...args: Parameters<typeof storeSpies.startLobbyDraft>) => storeSpies.startLobbyDraft(...args),
  startMapVote,
  setBanSelectionStepToken: (next: string | null) =>
    setUiMockState(draft => {
      draft.banSelectionStepToken = next
    }),
  tagFilters: () => uiMockState.tagFiltersState,
  teamPlacementOrder: () => uiMockState.teamPlacementOrder,
  toggleDetail: (leaderId: string) =>
    setUiMockState(draft => {
      draft.detailLeaderId = draft.detailLeaderId === leaderId ? null : leaderId
    }),
  toggleBanSelection: (leaderId: string, maxBans: number) => {
    if (uiMockState.banSelections.includes(leaderId)) {
      setUiMockState(draft => {
        draft.banSelections = draft.banSelections.filter(id => id !== leaderId)
      })
      return
    }
    if (uiMockState.banSelections.length >= maxBans) return
    setUiMockState(draft => {
      draft.banSelections.push(leaderId)
    })
  },
  toggleFfaPlacement: (...args: Parameters<typeof storeSpies.toggleFfaPlacement>) =>
    storeSpies.toggleFfaPlacement(...args),
  toggleHiddenDraftLeaderSelection,
  toggleLeaderFavorite: (leaderId: string) => {
    if (uiMockState.favoriteLeaderIds.includes(leaderId)) {
      setUiMockState(draft => {
        draft.favoriteLeaderIds = draft.favoriteLeaderIds.filter(id => id !== leaderId)
      })
      return
    }
    setUiMockState(draft => {
      draft.favoriteLeaderIds.push(leaderId)
    })
  },
  togglePickSelection: (leaderId: string) => {
    setPickSelections(uiMockState.pickSelections[0] === leaderId ? [] : [leaderId])
  },
  toggleTagFilter: (tag: string) => {
    const category = getTagCategory(tag)
    if (!category) return
    const nextTags = uiMockState.tagFiltersState[category].includes(tag)
      ? uiMockState.tagFiltersState[category].filter(current => current !== tag)
      : [...uiMockState.tagFiltersState[category], tag]
    setUiMockState(draft => {
      draft.tagFiltersState[category] = nextTags
    })
  },
  toggleTeamPlacement: (...args: Parameters<typeof storeSpies.toggleTeamPlacement>) =>
    storeSpies.toggleTeamPlacement(...args),
  toggleLobbyPremadeLink: async () => ({ ok: true }),
  updateDraftSteamLobbyLink: (...args: Parameters<typeof storeSpies.updateDraftSteamLobbyLink>) =>
    storeSpies.updateDraftSteamLobbyLink(...args),
  updateLobbyConfig: (...args: Parameters<typeof storeSpies.updateLobbyConfig>) =>
    storeSpies.updateLobbyConfig(...args),
  updateLobbyMode: (...args: Parameters<typeof storeSpies.updateLobbyMode>) => storeSpies.updateLobbyMode(...args),
  userId: () => uiMockState.userId,
}))
type ConnectionStatus = 'disconnected' | 'connecting' | 'reconnecting' | 'connected' | 'error'
