import type { GameSettingsObservation, GameSettingsValues } from '@civup/game'
import type { AssociatedGameCaptureContext } from '@civup/session/game-archive'
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { createSignal, untrack } from 'solid-js'
import { isDesktop } from './desktop-platform'

export interface RecordingPreferences {
  record: boolean
  autoUpload: boolean
  retentionDays: number
  saveFolders: string[]
  gameFolder: string | null
  bgeAuto?: boolean
  bridgeEnabled: boolean
  bridgeDx12: boolean
  /** The pace overlay opens by itself during a game. */
  overlay: boolean
}
export interface LobbyPreview {
  sessionId: string
  key: string
  revision: number
  bound: boolean
  editable: boolean
  /** The app links this lobby to the match by itself. */
  link: boolean
  /** The viewer is the CivUp host. */
  host?: boolean
  /** This app still has seats to put in order. */
  follow?: boolean
  /** The host applied the lobby, so the seats follow the saved order. */
  applied?: boolean
  /** Version of the saved seat order, or null when the server keeps none. */
  order?: number | null
  /** People in Civ the host has to name, and who they were named. */
  people?: { slot: number; seat: number | null }[]
  seats: {
    lobbySlot: number
    /** Where this player belongs in Civ. */
    place: number
    draftSeat: number
    team: number | null
    player: string | null
    leader: string | null
    slot: number | null
    /** The game's code for the leader picked in Civ, when it is not the drafted one. */
    actual?: string | null
    own?: boolean
    waitingFor?: string | null
    status: 'matched' | 'missing' | 'waiting' | 'moving' | 'blocked' | 'leader' | 'team' | 'position' | 'unknown'
  }[]
  differences: {
    field: keyof GameSettingsValues | 'ruleset' | 'preset' | 'huts' | 'alliances'
    display: string | number | boolean
    enabled: boolean
    manual: boolean
  }[]
}
type LobbyCommand =
  | { kind: 'pair' | 'unpair' | 'retry'; key: string }
  | { kind: 'pick'; key: string; slot: number; seat: number | null }
  | { kind: 'swap'; a: number; b: number; version: number }
  | { kind: 'apply'; key: string; revision: number }

export interface GameConnection {
  lobbyAvailable?: boolean
  lobbyFailed?: boolean
  lobby?: LobbyPreview | null
  automaticResult?: { sessionId: string; state: 'pending' | 'accepted' | 'completed' | 'manual' } | null
  historyIntent?: string | null
  history?: GameHistoryItem[] | null
  intent?: { token: string; sessionId: string; attemptId: string; settingsRevision: number } | null
  discoveryIntent?: string | null
  observationIntent?: string | null
  observedSlots?: { slot: number; team: number | null; human: boolean | null; leader: string | null }[]
  version: number
  enabled: boolean
  connected: boolean
  gameRunning?: boolean | null
  gameForeground?: boolean | null
  host?: boolean | null
  editable?: boolean
  paused?: boolean | null
  turn?: number | null
  dllVersion?: string | null
  observedAt?: number | null
  serverSettingsRevision?: number | null
  context?: number | null
  engineRevision?: number | null
  gameBuild?: string | null
  worker?: 'starting' | 'active' | 'stopped' | null
  phase?: 'unknown' | 'lobby' | 'game' | 'loading' | 'left' | 'unavailable' | null
  slotPatchSupported?: boolean
  steamLobbySupported?: false
  bound?: boolean
  paired?: boolean
  owned?: boolean
  pending?: boolean
  /** Civ is still running, but its connection stopped answering. */
  lost?: boolean
  /** Civ is running in both its DirectX 11 and DirectX 12 versions. */
  bothVersions?: boolean
  discoveryGeneration?: number
  candidates?: { index: number; backend: string; phase: string; dllVersion: string }[]
  observedSettings?: { field: string; value: string | number | boolean | null }[]
  result?: { code: string; differences: string[] } | null
  error?: { code: string } | null
  completeResults?: number
}
export interface GameHistoryItem {
  id: string
  state: 'retained' | 'forgetPending' | 'ended'
  observations: number
  commands: number
  typedOutcomes: number
  bytes: number
  reportPinned: boolean
  journalTailComplete: boolean
}
export interface SavedGame {
  practice?: boolean
  name: string | null
  id: string
  at: number
  turn: number | null
  mapFile: string | null
  playing: boolean
  saves: number
  reviewId: string | null
  analysis: 'none' | 'running' | 'failed' | 'done'
  matchIds: string[]
  outside: boolean
  players: SavedGamePlayer[]
  self: number | null
  build: { districts: string[]; maxCities: number | null; governors: string[] } | null
}
export interface SavedGamePlayer {
  slot: number
  name: string | null
  leader: string | null
  civilization: string | null
  team: number | null
}
export interface SavedGames {
  games: SavedGame[]
  total: number
  reading: boolean
}
export interface SavedTurn {
  id: string
  turn: number | null
  at: number
}
export interface CompanionState {
  gamesRevision?: number
  analyses?: { id: string; at: number }[]
  resultPrompt?: { sessionId: string; accountId: string } | null
  captureOptions?: {
    logging: boolean | null
    frequency: number | null
    keep: number | null
    ready: boolean
    running: boolean | null
  }
  exportId?: string | null
  preferences: RecordingPreferences
  archiveFolder: string
  storage: {
    sizeGb: 2 | 5 | 10 | 20
    choose: boolean
    unsure: boolean
    keepForever: boolean
    custom: boolean
    movingTo: string | null
    deletingOldCopy?: boolean
    oldFolder: string | null
    oldFolderBytes: number | null
    waiting: 'civ' | 'packing' | 'busy' | null
    moveError: 'storage_full' | 'storage_failed' | null
  }
  status: {
    available: boolean
    recording: boolean
    archive_bytes: number
    database_bytes: number
    pending_uploads: number
    staging_bytes: number
    upload_storage_bytes: number
    storage_truncated: boolean
  }
  issues: string[]
  /** A game picked with "Add game" is being read. */
  adding?: boolean
  error: { code: string } | null
  association: { sessionId: string; attemptId: string; expiresAt: number } | null
  associationIntent: string | null
  upload: {
    state: string
    sentBytes: number
    totalBytes: number
    code: string | null
    operationId?: string | null
    externalGameId?: string | null
    sessionId?: string | null
  }
  manualUploadPending: boolean
  canonicalUploadPending: boolean
  componentBusy: boolean
  game: GameConnection
}
export interface UploadRecoveryItem {
  id: string
  kind: 'match' | 'external'
  sessionId: string | null
  state: 'preparing' | 'pending' | 'paused' | 'closed' | 'reconciling' | 'completed' | 'stopped' | 'unknown'
  bytes: number
  retained: boolean
  canResume: boolean
  canStop: boolean
  canPreserve: boolean
  canRemove: boolean
}
export interface Installation {
  gameDir: string
  state: 'unmanaged' | 'installed' | 'repair_required' | 'recovery_required'
  installedVersion: string | null
  recordedVersion: string | null
  recoveryPending: boolean
  originalsVerified: boolean | null
  /** BGE was copied into the game folder without CivUp. */
  installedByHand?: boolean
  customBuild?: boolean
  update: 'unknown' | 'current' | 'available' | 'older_release' | 'repair_required'
  files: { name: string; state: 'missing' | 'unmanaged' | 'installed' | 'recorded_original' | 'changed' }[]
}
export interface ComponentRelease {
  id: string
  version: string
  downloaded: boolean
  gameCompatibilityVerified: boolean
}
export interface ComponentResult {
  installation?: Installation | null
  release?: ComponentRelease
  detection?: { candidates: { gameDir: string; steamLibrary: string }[]; issues: unknown[] }
  completed?: boolean
  inspectionError?: { code: string } | null
}
export type ComponentAction =
  | { kind: 'detect' | 'inspect' | 'check' | 'remove' | 'recover' }
  | { kind: 'download' | 'update'; release_id: string }
  | { kind: 'replace'; release_id: string; game_dir: string }
  | { kind: 'install'; release_id: string; acknowledge_unverified_originals: boolean }

const [companionState, setState] = createSignal<CompanionState | null>(null)
const [companionBusy, setBusy] = createSignal(false)
const [componentOperationBusy, setComponentBusy] = createSignal(false)
export interface CompanionFailure {
  code: string
  turns?: number[]
}
const [companionError, setError] = createSignal<string | CompanionFailure | null>(null)
const [uploadRecovery, setUploadRecovery] = createSignal<UploadRecoveryItem[]>([])
let listening: Promise<() => void> | undefined
let connections = 0
let connectionEpoch = 0
let refreshPromise: Promise<void> | undefined
let recordingPending = false
let componentPending = false

export { companionState, companionBusy, componentOperationBusy, companionError, uploadRecovery }
/** Read-only hints for explicit host mapping, never account/player identity proof. No association is required. */
export function gameSlotObservation(token: string) {
  const game = companionState()?.game
  if (
    !token ||
    game?.observationIntent !== token ||
    game.phase !== 'lobby' ||
    !game.observedAt ||
    game.observedAt > Date.now() ||
    Date.now() - game.observedAt > 15_000 ||
    !game.dllVersion ||
    !game.observedSlots?.length
  )
    return null
  if (
    game.observedSlots.length > 62 ||
    game.observedSlots.some(
      (s, i, a) =>
        !Number.isInteger(s.slot) || s.slot < 0 || s.slot > 61 || a.slice(0, i).some(old => old.slot === s.slot),
    )
  )
    return null
  const slots = game.observedSlots.map(s => ({
    slot: s.slot,
    team: typeof s.team === 'number' && Number.isInteger(s.team) && s.team >= -1 && s.team <= 63 ? s.team : null,
    human: typeof s.human === 'boolean' ? s.human : null,
    leader: typeof s.leader === 'string' && /^LEADER_[A-Z0-9_]{1,121}$/.test(s.leader) ? s.leader : null,
  }))
  return {
    selectionToken: token,
    observedAt: game.observedAt,
    source: { id: 'better-dlls', version: game.dllVersion },
    slots,
  }
}
/** Partial observed values only; the match editor owns previewing/importing them. */
export function gameCommandIntent(sessionId: string): { session: string; intent: string } | undefined {
  const state = companionState()
  const intent = state?.game.intent
  if (
    !intent ||
    intent.sessionId !== sessionId ||
    state?.association?.sessionId !== sessionId ||
    state.association.attemptId !== intent.attemptId ||
    state.association.expiresAt <= Date.now()
  )
    return undefined
  return { session: sessionId, intent: intent.token }
}
export function gameSettingsObservation(sessionId: string, token: string): GameSettingsObservation | null {
  const game = companionState()?.game
  if (gameCommandIntent(sessionId)?.intent !== token || game?.serverSettingsRevision !== game?.intent?.settingsRevision)
    return null
  if (
    !game?.bound ||
    game.phase !== 'lobby' ||
    !game.observedAt ||
    game.observedAt > Date.now() ||
    game.serverSettingsRevision == null ||
    !game.dllVersion ||
    Date.now() - game.observedAt > 15_000
  )
    return null
  const values: GameSettingsValues = {}
  const speeds: Record<string, NonNullable<GameSettingsValues['speed']>> = {
    GAMESPEED_ONLINE: 'online',
    GAMESPEED_QUICK: 'quick',
    GAMESPEED_STANDARD: 'standard',
    GAMESPEED_EPIC: 'epic',
    GAMESPEED_MARATHON: 'marathon',
  }
  const eras: Record<string, NonNullable<GameSettingsValues['startingEra']>> = {
    ERA_ANCIENT: 'ancient',
    ERA_CLASSICAL: 'classical',
    ERA_MEDIEVAL: 'medieval',
    ERA_RENAISSANCE: 'renaissance',
    ERA_INDUSTRIAL: 'industrial',
    ERA_MODERN: 'modern',
    ERA_ATOMIC: 'atomic',
    ERA_INFORMATION: 'information',
  }
  for (const setting of game.observedSettings ?? []) {
    if (setting.field === 'speed' && typeof setting.value === 'string') {
      const speed = speeds[setting.value]
      if (speed) values.speed = speed
    }
    if (setting.field === 'startingEra' && typeof setting.value === 'string') {
      const era = eras[setting.value]
      if (era) values.startingEra = era
    }
    if (
      setting.field === 'cityStateCount' &&
      typeof setting.value === 'number' &&
      Number.isInteger(setting.value) &&
      setting.value >= 0
    )
      values.cityStateCount = setting.value
    for (const field of [
      'barbarians',
      'scoreVictory',
      'scienceVictory',
      'dominationVictory',
      'cultureVictory',
      'diplomaticVictory',
      'religiousVictory',
    ] as const)
      if (setting.field === field && typeof setting.value === 'boolean') values[field] = setting.value
  }
  if (!Object.keys(values).length) return null
  return {
    schemaVersion: 1,
    agreementRevision: game.serverSettingsRevision,
    observedAt: game.observedAt,
    source: { id: 'better-dlls', version: game.dllVersion },
    values,
  }
}
export function refreshCompanion(_after?: undefined, fresh = false): Promise<void> {
  if (!isDesktop()) return Promise.resolve()
  const epoch = connectionEpoch
  if (refreshPromise) {
    return fresh
      ? refreshPromise.then(() => {
          if (epoch === connectionEpoch) return refreshCompanion()
        })
      : refreshPromise
  }
  const promise = invoke<CompanionState>('companion_state')
    .then(
      value =>
        epoch === connectionEpoch &&
        setState(previous =>
          previous && previous.game.version > value.game.version ? { ...value, game: previous.game } : value,
        ),
    )
    .then(async () => {
      if (epoch !== connectionEpoch) return
      if (companionError() === 'old_copy_differs' && !companionState()?.storage?.oldFolder) setError(null)
      try {
        const items = await invoke<UploadRecoveryItem[]>('companion_upload_recovery')
        if (epoch === connectionEpoch) setUploadRecovery(items)
      } catch {
        if (epoch === connectionEpoch) setUploadRecovery([])
      }
    })
    .catch(error => {
      console.error('Recording state failed', error)
      if (epoch === connectionEpoch) setError('recording_failed')
    })
    .finally(() => {
      if (refreshPromise === promise) refreshPromise = undefined
    })
  refreshPromise = promise
  return promise
}
export function retryCompanion() {
  setError(null)
  return refreshCompanion(undefined, true)
}
export async function connectCompanion(): Promise<() => void> {
  if (!isDesktop()) return () => {}
  connections++
  listening ??= listen<{ error?: CompanionFailure | null; game?: GameConnection }>('companion-changed', event => {
    if (!connections) return
    if (event.payload?.error) setError(event.payload.error.turns ? event.payload.error : event.payload.error.code)
    const game = event.payload?.game
    if (game && untrack(companionState))
      setState(previous => (previous && game.version > previous.game.version ? { ...previous, game } : previous))
    else void refreshCompanion()
  }).catch(error => {
    listening = undefined
    console.error('Recording subscription failed', error)
    return () => {}
  })
  const unlisten = await listening
  if (connections) void refreshCompanion(undefined, true)
  let connected = true
  return () => {
    if (!connected) return
    connected = false
    if (--connections) return
    connectionEpoch++
    unlisten()
    listening = undefined
    refreshPromise = undefined
    setState(null)
    setUploadRecovery([])
  }
}

let visible: { session: string | null; account: string | null; view: string; ready: Promise<unknown> } | undefined
let viewQueue: Promise<unknown> = Promise.resolve()
export function setCompanionVisibleSession(session: string | null, account: string | null) {
  if (!isDesktop()) return
  const view = crypto.randomUUID()
  const ready = viewQueue.catch(() => {}).then(() => invoke('companion_visible_session', { session, view }))
  viewQueue = ready
  visible = { session, account, view, ready }
  void ready.catch(error => console.error('Native visible match failed', error))
}
/** The leaders of the newest save in these seats; none in the lobby, where it is from an earlier game. */
export async function recordedSeatLeaders(after: number, slots: number[]) {
  const phase = companionState()?.game.phase
  if (!isDesktop() || phase === 'lobby' || phase === 'loading') return null
  try {
    return await invoke<string[] | null>('companion_seat_leaders', { after, slots })
  } catch (error) {
    console.error('Recorded leaders could not be read', error)
    return null
  }
}
/** Called synchronously at Confirm/Retry, not when the approval response arrives. */
export function prepareRecordingAssociation(session: string, account: string | null) {
  if (!isDesktop()) return Promise.resolve(undefined)
  const original = visible
  const intent = companionState()?.associationIntent
  const selection = companionState()?.game.observationIntent ?? null
  const current = () => original === visible && original?.session === session && original.account === account
  return (async () => {
    try {
      if (!original || !current() || !intent) throw new Error('Recording connection is unavailable')
      await original.ready
      if (!current()) throw new Error('Recording selection changed')
      const operation = await invoke<string>('companion_prepare_approval', {
        session,
        view: original.view,
        intent,
        selection,
      })
      return async (context: AssociatedGameCaptureContext) => {
        if (!current() || context.sessionId !== session || context.accountId !== account)
          throw new Error('Recording selection changed')
        await invoke('companion_approve_association', {
          session,
          view: original.view,
          operation,
          attempt: context.attemptId,
          revision: context.revision,
        })
        if (current()) await refreshCompanion(undefined, true)
      }
    } catch (error) {
      // Recording confirmation itself remains available even if the optional native connection fails.
      return () => {
        throw error
      }
    }
  })()
}
async function companionAction<T = void>(
  command: string | (() => Promise<T>),
  args?: Record<string, unknown>,
  group: 'recording' | 'component' | 'cancel' | 'background' = 'recording',
): Promise<T | undefined> {
  const update = group === 'component' ? setComponentBusy : setBusy
  // Cancelling and long analyses run beside other actions.
  const exclusive = group === 'recording' || group === 'component'
  if (!isDesktop() || (exclusive && (group === 'component' ? componentPending : recordingPending))) return undefined
  if (exclusive) {
    if (group === 'component') componentPending = true
    else recordingPending = true
    update(true)
  }
  setError(null)
  try {
    const result = typeof command === 'function' ? await command() : await invoke<T>(command, args)
    await refreshCompanion(undefined, true)
    return result
  } catch (error) {
    console.error('Native game action failed', error)
    const code =
      error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code
        : 'recording_failed'
    const turns =
      error && typeof error === 'object' && 'turns' in error && Array.isArray(error.turns)
        ? error.turns.filter(Number.isSafeInteger)
        : undefined
    if (command === 'companion_storage_preview' && code !== 'archive_not_ready') setError('archive_preview_failed')
    else setError(turns?.length ? { code, turns } : code)
    return undefined
  } finally {
    if (exclusive) {
      if (group === 'component') componentPending = false
      else recordingPending = false
      update(false)
    }
  }
}

/** The app keeps the Civ lobby current by itself; this makes it look right away. */
export function lobbyChanged() {
  if (!isDesktop()) return
  void invoke('companion_lobby_changed').catch(error => console.error('Civ lobby update failed', error))
}

// Only these native actions accept UI data; no path, credential, association or shell command is accepted.
export const companion = {
  enableCapture: () => companionAction('companion_enable_capture'),
  chooseSource: () => companionAction<boolean>('companion_choose_source'),
  bgeAuto: (enabled: boolean) => companionAction('companion_bge_auto', { enabled }),
  overlayAuto: (enabled: boolean) => companionAction('pace_overlay_auto', { enabled }),
  gameEnable: (enabled: boolean, dx12: boolean) => companionAction('companion_game_enable', { enabled, dx12 }),
  lobby: async (session: string, command: LobbyCommand) => {
    const original = visible
    const intent = companionState()?.game.observationIntent
    if (!original || original.session !== session || !intent) return
    await original.ready
    if (original !== visible || intent !== companionState()?.game.observationIntent) return
    return companionAction('companion_game', {
      action: { kind: 'lobby', view: original.view, command },
      session,
      intent,
    })
  },
  game: (
    action:
      | { kind: 'pair' | 'bind_attempt' | 'unpair' | 'retry' }
      | { kind: 'select'; index: number; generation: number },
    selected?: { session: string; intent: string },
  ) => {
    const intent = action.kind === 'select' ? companionState()?.game.discoveryIntent : selected?.intent
    if (!intent) {
      setError('association_changed')
      return Promise.resolve()
    }
    return companionAction('companion_game', { action, intent, session: selected?.session })
  },
  forgetSource: (index: number) => companionAction('companion_forget_source', { index }),
  preferences: (record: boolean, autoUpload: boolean, retentionDays: number) =>
    companionAction('companion_preferences', { record, autoUpload, retentionDays }),
  storagePreview: (change: { days: number } | { sizeGb: number }) =>
    companionAction<{ games: number; bytes: number }>('companion_storage_preview', change),
  setStorage: (sizeGb: number, keepForever: boolean, days?: number) => {
    const preferences = companionState()?.preferences
    return companionAction(async () => {
      if (days !== undefined) {
        if (!preferences) return
        const { record, autoUpload } = preferences
        await invoke('companion_preferences', { record, autoUpload, retentionDays: days })
      }
      await invoke('companion_set_storage', { sizeGb, keepForever })
    })
  },
  moveArchive: (reset: boolean) => companionAction<boolean>('companion_move_archive', { reset }),
  deleteOldCopy: () => companionAction<CompanionState>('companion_delete_old_copy', undefined, 'background'),
  cancelMove: () => companionAction('companion_cancel_archive_move'),
  analyzeGame: (id: string) => companionAction<string>('companion_analyze_game', { id }, 'background'),
  addGame: (folder: boolean) => companionAction<string | null>('companion_add_game', { folder }),
  exportGame: (id: string) => companionAction<boolean>('companion_export_game', { id }),
  deleteGame: async (id: string) => (await companionAction('companion_delete_game', { id })) !== undefined,
  export: (artifact: string) => companionAction<boolean>('companion_export', { artifact }),
  cancelExport: (id: string) => companionAction('companion_cancel_export', { id }, 'cancel'),
  exportHistory: (id: string, intent: string) => companionAction<boolean>('companion_export_history', { id, intent }),
  removeHistory: (id: string, intent: string) => companionAction('companion_remove_history', { id, intent }),
  discardHistory: (id: string, intent: string) => companionAction('companion_discard_history', { id, intent }),
  recoverUpload: (id: string, action: 'resume' | 'stop' | 'preserve' | 'remove_local') =>
    companionAction('companion_recover_upload', { id, action }),
  associate: (session: string) => {
    const intent = companionState()?.associationIntent
    if (!intent) {
      setError('association_changed')
      return Promise.resolve()
    }
    return companionAction('companion_associate', { session, intent })
  },
  upload: () => companionAction('companion_upload'),
  cancelUpload: (id = companionState()?.upload.operationId) =>
    id ? companionAction('companion_cancel_upload', { id }, 'cancel') : Promise.resolve(),
  sendSave: (id: string) => companionAction<boolean>('companion_send_save', { id }),
  resumeFinishedGame: () => companionAction('companion_resume_finished_game'),
  chooseGame: () => companionAction<ComponentResult | null>('companion_choose_game', undefined, 'component'),
  component: (action: ComponentAction) =>
    companionAction<ComponentResult>('companion_component', { action }, 'component'),
}
