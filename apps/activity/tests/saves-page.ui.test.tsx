import type { CompanionState, SavedGame, SavedGames } from '../src/client/platform/companion'
import { createRouter } from '@solidjs/router'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { LocalSavesPage } from '../src/client/client/LocalSavesPage'
import { OverlaySettings } from '../src/client/client/OverlaySettings'
import { RecordingSettings } from '../src/client/client/RecordingSettings'
import { connectCompanion, refreshCompanion } from '../src/client/platform/companion'
import { chooseDropdown } from './dropdown-fixtures'

const native = vi.hoisted(() => ({ invoke: vi.fn(), listen: vi.fn(() => Promise.resolve(() => undefined)) }))
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }))
vi.mock('@tauri-apps/api/event', () => ({ listen: native.listen }))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('../src/client/client/Habits', () => ({ Habits: () => null }))
vi.mock('../src/client/client/account', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/client/client/account')>()),
  account: () => ({ playerId: '101' }),
}))

const review = 'b'.repeat(64)

function state(): CompanionState {
  return {
    gamesRevision: 1,
    captureOptions: { logging: true, frequency: 1, keep: 500, ready: true, running: true },
    preferences: {
      record: true,
      autoUpload: false,
      retentionDays: 30,
      saveFolders: [],
      gameFolder: null,
      bridgeEnabled: false,
      bridgeDx12: false,
      overlay: false,
    },
    storage: {
      sizeGb: 2,
      choose: false,
      unsure: false,
      keepForever: false,
      custom: false,
      movingTo: null,
      oldFolder: null,
      oldFolderBytes: null,
      waiting: null,
      moveError: null,
    },
    archiveFolder: 'C:/Example/archive',
    status: {
      available: true,
      recording: true,
      archive_bytes: 2_000_000,
      database_bytes: 0,
      pending_uploads: 0,
      staging_bytes: 0,
      upload_storage_bytes: 0,
      storage_truncated: false,
    },
    issues: [],
    error: null,
    association: null,
    associationIntent: null,
    upload: { state: 'idle', sentBytes: 0, totalBytes: 0, code: null },
    manualUploadPending: false,
    canonicalUploadPending: false,
    componentBusy: false,
    game: { version: 1, enabled: false, connected: false },
  }
}

function game(value: Partial<SavedGame> & { id: string }): SavedGame {
  return {
    at: Date.now() - 86_400_000,
    turn: 31,
    mapFile: null,
    playing: false,
    saves: 3,
    reviewId: null,
    analysis: 'none',
    matchIds: [],
    name: null,
    outside: false,
    players: [
      { slot: 0, name: 'Miklo', leader: null, civilization: null, team: null },
      { slot: 1, name: 'Lautaro', leader: null, civilization: null, team: null },
    ],
    self: 0,
    build: null,
    ...value,
  }
}

const match = {
  id: 'match-1',
  gameMode: '1v1',
  modeLabel: '1v1',
  createdAt: 1000,
  completedAt: 2000,
  playType: 'ranked',
  resolvedMap: null,
  leaderDataVersion: null,
  participants: [
    {
      playerId: '101',
      displayName: 'Miklo',
      avatarUrl: null,
      leaderId: null,
      team: 0,
      placement: 1,
      rating: { system: 'rp', before: 100, after: 111, delta: 11, ready: true },
      build: null,
    },
  ],
  analysis: { status: 'unavailable' },
}

let current: CompanionState
let list: SavedGames
let replies: Record<string, unknown>

beforeEach(async () => {
  current = state()
  list = { games: [], total: 0, reading: false }
  replies = { companion_storage_preview: { games: 12, bytes: 410_000_000 } }
  native.invoke.mockReset()
  native.invoke.mockImplementation((command: string) => {
    if (command === 'companion_state') return Promise.resolve(current)
    if (command === 'companion_games') return Promise.resolve(list)
    if (command in replies) {
      const reply = replies[command]
      return typeof reply === 'function' ? (reply as () => Promise<unknown>)() : Promise.resolve(reply)
    }
    return Promise.resolve(command === 'companion_save_requests' || command === 'companion_upload_recovery' ? [] : null)
  })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ items: [match], nextCursor: null })),
  )
  await refreshCompanion(undefined, true)
  flush()
})

function saves(games: SavedGame[] = []) {
  list = { games, total: games.length, reading: false }
  window.history.replaceState(null, '', '/saves')
  const Router = createRouter({
    routes: [
      { path: '/saves', component: () => <LocalSavesPage /> },
      { path: '/games/:gameId', component: () => <p>review page</p> },
      { path: '/settings/:section', component: () => <p>settings page</p> },
    ],
  })
  return render(() => <Router />)
}

async function change(next: (value: CompanionState) => void) {
  current = state()
  next(current)
  await refreshCompanion(undefined, true)
  flush()
}

const row = async (name: string) => within(await screen.findByRole('article', { name }))

test('each row offers what can be done with that game', async () => {
  saves([
    game({ id: 'live', playing: true }),
    game({ id: 'won', reviewId: review, analysis: 'done', matchIds: ['match-1'] }),
    game({ id: 'new', players: game({ id: 'x' }).players.slice(0, 1) }),
    game({ id: 'other', reviewId: 'c'.repeat(64), analysis: 'done', outside: true }),
  ])

  const playing = await row('Playing now')
  expect(playing.queryByRole('button', { name: 'Open overlay' })).toBeNull()
  expect(playing.queryByRole('button', { name: 'Game actions' })).toBeNull()

  const won = await row('Victory')
  expect(won.getByText('+11')).toBeTruthy()
  expect(won.getByRole('link', { name: /^Victory/ }).getAttribute('href')).toBe(`/games/local-${review}`)
  expect(won.queryByRole('button', { name: 'Analyze' })).toBeNull()

  const unread = await row('1 player')
  expect(unread.getByRole('button', { name: 'Analyze' })).toBeTruthy()
  expect(unread.queryByRole('link', { name: /players/ })).toBeNull()

  const outside = await row('1v1')
  expect(outside.getByText('Unknown')).toBeTruthy()
  expect(outside.queryByText(/RP/)).toBeNull()
})

test('a linked match CivUp has no result for shows none', async () => {
  saves([game({ id: 'open', matchIds: ['unreported'] })])
  const unreported = await row('2 players')
  await waitFor(() => expect(fetch).toHaveBeenCalled())
  expect(unreported.queryByText('Unknown')).toBeNull()
  expect(unreported.queryByText(/Victory|Defeat/)).toBeNull()
})

test('Analyze runs once for that game and waits for it', async () => {
  let finish: (value: string) => void = () => {}
  replies.companion_analyze_game = () => new Promise<string>(resolve => (finish = resolve))
  saves([game({ id: 'new' })])
  fireEvent.click(await screen.findByRole('button', { name: 'Analyze' }))
  flush()
  expect(native.invoke).toHaveBeenCalledWith('companion_analyze_game', { id: 'new' })
  const analyzing = screen.getByRole('button', { name: 'Analyze' }) as HTMLButtonElement
  expect(analyzing.disabled).toBe(true)
  expect(analyzing.getAttribute('aria-busy')).toBe('true')
  finish(review)
  await waitFor(() => expect(analyzing.disabled).toBe(false))
})

test('deleting asks first and stays open when the game is still being uploaded', async () => {
  replies.companion_delete_game = () => Promise.reject({ code: 'recording_pinned' })
  saves([game({ id: 'new' })])
  fireEvent.click(await screen.findByRole('button', { name: 'Game actions' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete game' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Delete this game?' }))
  expect(native.invoke).not.toHaveBeenCalledWith('companion_delete_game', expect.anything())
  fireEvent.click(dialog.getByRole('button', { name: 'Delete game' }))
  expect((await dialog.findByRole('alert')).textContent).toMatch(/unfinished upload.*moderator/)
  expect(native.invoke).toHaveBeenCalledWith('companion_delete_game', { id: 'new' })

  replies.companion_delete_game = null
  fireEvent.click(dialog.getByRole('button', { name: 'Delete game' }))
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})

test('failed exports identify unreadable turns and distinguish damaged logs', async () => {
  saves([game({ id: 'broken' })])
  for (const [error, message] of [
    [{ code: 'save_damaged', turns: [8, 14] }, 'CivUp can’t read turns 8, 14.'],
    [{ code: 'save_damaged', turns: [8] }, 'CivUp can’t read turn 8.'],
    [{ code: 'save_damaged' }, 'CivUp can’t read this save.'],
    [{ code: 'log_damaged' }, 'CivUp can’t read this game’s logs.'],
  ] as const) {
    replies.companion_export_game = () => Promise.reject(error)
    fireEvent.click(await screen.findByRole('button', { name: 'Game actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: 'Export as ZIP' }))
    expect(await screen.findByText(message)).toBeTruthy()
  }
})

test('the menu exports the whole recording or one turn', async () => {
  replies.companion_game_saves = [{ id: 'd'.repeat(64), turn: 12, at: 1000 }]
  saves([game({ id: 'new', matchIds: ['match-9'] })])
  const open = async (item: string) => {
    fireEvent.click(await screen.findByRole('button', { name: 'Game actions' }))
    fireEvent.click(await screen.findByRole('menuitem', { name: item }))
  }
  expect(native.invoke).not.toHaveBeenCalledWith('companion_game_saves', expect.anything())
  await open('Export as ZIP')
  expect(native.invoke).toHaveBeenCalledWith('companion_export_game', { id: 'new' })
  await open('Export one turn')
  const dialog = within(await screen.findByRole('dialog', { name: 'Export one turn' }))
  fireEvent.click(await dialog.findByRole('button', { name: 'Export' }))
  expect(native.invoke).toHaveBeenCalledWith('companion_export', { artifact: 'd'.repeat(64) })
})

test('Recording is claimed only while Civ is open and saving every turn', async () => {
  saves()
  const status = () => screen.getByRole('status').textContent
  await waitFor(() => expect(status()).toBe('Saving game'))
  await change(value => (value.captureOptions!.running = false))
  expect(status()).toBe('Ready to save')
  await change(value => (value.captureOptions!.frequency = 10))
  expect(status()).toBe('Civ isn’t saving every turn')
  expect(screen.getByRole('link', { name: 'Set up autosaves' }).getAttribute('href')).toBe('/settings/recording')
  await change(value => (value.preferences.record = false))
  expect(status()).toBe('Saving is off')
  await change(value => (value.status.recording = false))
  expect(status()).toBe('Saving stopped')
})

test.each([
  { issues: ['StorageFull'], error: null },
  { issues: [], error: { code: 'storage_full' } },
])('full storage is said once, with what to do about it', async ({ issues, error }) => {
  await change(value => {
    value.issues = issues
    value.error = error
  })
  saves()
  expect((await screen.findByRole('alert')).textContent).toContain('Delete a game you no longer need')
  expect(screen.getAllByText(/no room for new saves/)).toHaveLength(1)
  expect(screen.queryByText(/may be missing/)).toBeNull()
  expect(screen.queryByRole('link', { name: 'Set up autosaves' })).toBeNull()
})

test('a first read of the recording status that fails can be retried', async () => {
  ;(await connectCompanion())()
  let fails = true
  native.invoke.mockImplementation((command: string) => {
    if (command === 'companion_state') return fails ? Promise.reject(new Error('no')) : Promise.resolve(current)
    return Promise.resolve(command === 'companion_games' ? list : [])
  })
  await refreshCompanion(undefined, true)
  saves()
  expect((await screen.findByRole('alert')).textContent).toContain('Couldn’t check whether games are being saved.')
  expect(screen.queryByRole('status', { name: 'Loading…' })).toBeNull()
  fails = false
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
  await waitFor(() => expect(screen.getByRole('status').textContent).toBe('Saving game'))
  expect(screen.queryByRole('alert')).toBeNull()
})

test('an unavailable recording status offers Retry', async () => {
  await change(value => (value.status.available = false))
  saves()
  const retry = await screen.findByRole('button', { name: 'Try again' })
  current = state()
  fireEvent.click(retry)
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull())
})

test('a new player sees where games will appear', async () => {
  saves()
  expect(await screen.findByText('Games you play will appear here.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Show more' })).toBeNull()
})

test('older saves still being read are not reported as no games', async () => {
  saves()
  list.reading = true
  expect(await screen.findByRole('status', { name: 'Loading…' })).toBeTruthy()
  expect(screen.queryByText('Games you play will appear here.')).toBeNull()
})

test('a list that cannot be read says so instead of looking empty', async () => {
  native.invoke.mockImplementation((command: string) =>
    command === 'companion_games'
      ? Promise.reject(new Error('unknown command'))
      : Promise.resolve(command === 'companion_state' ? current : []),
  )
  saves()
  expect(await screen.findByText('Saved games could not be loaded.')).toBeTruthy()
  expect(screen.queryByText('Games you play will appear here.')).toBeNull()
})

test('Show more asks for more games', async () => {
  saves([game({ id: 'new' })])
  list.total = 40
  fireEvent.click(await screen.findByRole('button', { name: 'Show more' }))
  await waitFor(() => expect(native.invoke).toHaveBeenCalledWith('companion_games', { limit: 40 }))
})

const addFolder = async () => {
  fireEvent.click(screen.getByRole('button', { name: 'Add game' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'A folder' }))
  flush()
}

test('Add game opens the review of what was added, also when the list does not show it', async () => {
  replies.companion_add_game = review
  saves([game({ id: 'new' })])
  await screen.findByRole('article')
  await addFolder()
  expect(native.invoke).toHaveBeenCalledWith('companion_add_game', { folder: true })
  expect(await screen.findByText('review page')).toBeTruthy()
})

test('a game read after leaving the page does not pull the player back to it', async () => {
  let finish: (value: string) => void = () => {}
  replies.companion_add_game = () => new Promise<string>(resolve => (finish = resolve))
  const page = saves()
  await addFolder()
  page.unmount()
  window.history.replaceState(null, '', '/saves')
  finish(review)
  await waitFor(() => expect(native.invoke).toHaveBeenLastCalledWith('companion_upload_recovery'))
  await new Promise(resolve => setTimeout(resolve, 20))
  expect(window.location.pathname).toBe('/saves')
})

test('a placeholder for an added game waits until something is picked', async () => {
  let finish: (value: null) => void = () => {}
  replies.companion_add_game = () => new Promise<null>(resolve => (finish = resolve))
  saves()
  await addFolder()
  await waitFor(() => expect(screen.queryByRole('status', { name: 'Loading…' })).toBeNull())
  await change(value => (value.adding = true))
  expect(screen.getByRole('status', { name: 'Loading…' })).toBeTruthy()
  finish(null)
})

test('Export as ZIP is off while another action runs', async () => {
  let finish: (value: null) => void = () => {}
  replies.companion_add_game = () => new Promise<null>(resolve => (finish = resolve))
  saves([game({ id: 'new' })])
  await screen.findByRole('article')
  await addFolder()
  fireEvent.click(screen.getByRole('button', { name: 'Game actions' }))
  const item = () => screen.getByRole('menuitem', { name: 'Export as ZIP' }) as HTMLButtonElement
  await waitFor(() => expect(item().disabled).toBe(true))
  finish(null)
  await waitFor(() => expect(item().disabled).toBe(false))
})

test('a turn that cannot be exported says so in the dialog', async () => {
  replies.companion_game_saves = [{ id: 'd'.repeat(64), turn: 12, at: 1000 }]
  replies.companion_export = () => Promise.reject({ code: 'recording_missing' })
  saves([game({ id: 'new' })])
  fireEvent.click(await screen.findByRole('button', { name: 'Game actions' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Export one turn' }))
  const dialog = within(await screen.findByRole('dialog', { name: 'Export one turn' }))
  expect(dialog.queryByRole('alert')).toBeNull()
  fireEvent.click(await dialog.findByRole('button', { name: 'Export' }))
  expect(await dialog.findByRole('alert')).toBeTruthy()
})

test('uploads and save requests sit on their game, or above the list when it is not shown', async () => {
  replies.companion_save_requests = [
    { id: 'here', turn: 21, matchId: 'match-1' },
    { id: 'gone', turn: 5, matchId: 'older' },
  ]
  await change(value => {
    value.canonicalUploadPending = true
    value.association = { sessionId: 'match-1', attemptId: 'attempt', expiresAt: Date.now() + 60_000 }
  })
  saves([game({ id: 'won', matchIds: ['match-1'], reviewId: review, analysis: 'done' })])
  const won = await row('Victory')
  fireEvent.click(won.getByRole('button', { name: 'Resume upload' }))
  flush()
  expect(native.invoke).toHaveBeenCalledWith('companion_upload', undefined)
  expect(screen.getAllByRole('button', { name: 'Resume upload' })).toHaveLength(1)
  expect(screen.getByRole('button', { name: 'Send turn 5 of match older to a moderator' })).toBeTruthy()
  expect(native.invoke).not.toHaveBeenCalledWith('companion_send_save', expect.anything())
  const send = won.getByRole('button', { name: 'Send turn 21 to a moderator' }) as HTMLButtonElement
  await waitFor(() => expect(send.disabled).toBe(false))
  fireEvent.click(send)
  expect(native.invoke).toHaveBeenCalledWith('companion_send_save', { id: 'here' })
})

test('overlay settings live in the game settings', async () => {
  render(() => <OverlaySettings />)
  expect(screen.queryByRole('button', { name: 'Open overlay' })).toBeNull()
  const toggle = screen.getByRole('switch', { name: 'Open overlay automatically' })
  expect(toggle.getAttribute('aria-checked')).toBe('false')
  fireEvent.click(toggle)
  expect(native.invoke).toHaveBeenCalledWith('pace_overlay_auto', { enabled: true })
})

test('recording settings show storage used and the game records', async () => {
  await change(value => {
    value.game = {
      version: 2,
      enabled: false,
      connected: false,
      historyIntent: 'owner',
      history: [
        {
          id: 'synthetic-history',
          state: 'ended',
          observations: 1,
          commands: 0,
          typedOutcomes: 0,
          bytes: 1,
          reportPinned: false,
          journalTailComplete: true,
        },
      ],
    }
  })
  render(() => <RecordingSettings />)
  expect(screen.getByText('2 MB used')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: 'Export' }))
  expect(native.invoke).toHaveBeenCalledWith('companion_export_history', { id: 'synthetic-history', intent: 'owner' })
})

test('an update leaves every duration unselected until the player chooses', async () => {
  await change(value => Object.assign(value.storage, { choose: true, keepForever: true }))
  replies.companion_storage_preview = { games: 0, bytes: 0 }
  render(() => <RecordingSettings />)
  const keep = screen.getByRole('combobox', { name: 'Keep games for' })
  expect(keep.textContent).toBe('Choose')
  vi.spyOn(keep, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
  const user = userEvent.setup()
  await user.click(keep)
  const week = await screen.findByRole('option', { name: '7 days' })
  expect(screen.queryByRole('option', { selected: true })).toBeNull()
  await user.click(week)
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('companion_set_storage', { sizeGb: 2, keepForever: false }),
  )
  expect(native.invoke).toHaveBeenCalledWith('companion_storage_preview', { days: 7, sizeGb: 2 })
  expect(screen.queryByRole('dialog')).toBeNull()
})

test('a changed game list requires a fresh confirmation before deletion', async () => {
  render(() => <RecordingSettings />)
  await chooseDropdown(userEvent.setup(), 'Keep games for', '7 days')
  const first = await screen.findByRole('dialog', { name: 'Delete 12 games (410 MB)?' })
  expect(native.invoke).toHaveBeenCalledWith('companion_storage_preview', { days: 7 })
  await change(value => (value.gamesRevision = 2))
  replies.companion_storage_preview = { games: 13, bytes: 450_000_000 }
  fireEvent.click(within(first).getByRole('button', { name: 'Delete' }))
  await screen.findByRole('dialog', { name: 'Delete 13 games (450 MB)?' })
  expect(native.invoke).not.toHaveBeenCalledWith('companion_preferences', expect.anything())
})

test('sorting games leaves both limits alone', async () => {
  replies.companion_storage_preview = () => Promise.reject({ code: 'archive_not_ready' })
  render(() => <RecordingSettings />)
  await chooseDropdown(userEvent.setup(), 'Keep games for', '7 days')
  await screen.findByText('CivUp is still sorting your games. Try again in a moment.')
  expect(native.invoke).not.toHaveBeenCalledWith('companion_preferences', expect.anything())
  expect(native.invoke).not.toHaveBeenCalledWith('companion_set_storage', expect.anything())
})

test('a failed preview cannot shorten how long games are kept', async () => {
  replies.companion_storage_preview = () => Promise.reject({ code: 'storage_failed' })
  render(() => <RecordingSettings />)
  await chooseDropdown(userEvent.setup(), 'Keep games for', '7 days')
  await screen.findByText('Couldn’t check which games would be deleted.')
  expect(native.invoke).not.toHaveBeenCalledWith('companion_preferences', expect.anything())
  expect(native.invoke).not.toHaveBeenCalledWith('companion_set_storage', expect.anything())
})

test('a smaller size shows the actual loss, including a single game', async () => {
  await change(value => (value.storage.sizeGb = 10))
  replies.companion_storage_preview = { games: 1, bytes: 410_000_000 }
  render(() => <RecordingSettings />)
  await chooseDropdown(userEvent.setup(), 'Size limit', '5 GB')
  const dialog = await screen.findByRole('dialog', { name: 'Delete 1 game (410 MB)?' })
  expect(native.invoke).toHaveBeenCalledWith('companion_storage_preview', { sizeGb: 5 })
  expect(native.invoke).not.toHaveBeenCalledWith('companion_set_storage', expect.anything())
  fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('companion_set_storage', { sizeGb: 5, keepForever: false }),
  )
})

test('choosing Don’t delete again confirms unreadable settings after saving the days', async () => {
  await change(value => Object.assign(value.storage, { unsure: true, keepForever: true }))
  render(() => <RecordingSettings />)
  expect(screen.getByRole('combobox', { name: 'Keep games for' }).textContent).toBe('Choose')
  await chooseDropdown(userEvent.setup(), 'Keep games for', "Don't delete")
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('companion_set_storage', { sizeGb: 2, keepForever: true }),
  )
  expect(
    native.invoke.mock.calls.filter(([cmd]) => ['companion_preferences', 'companion_set_storage'].includes(cmd)),
  ).toEqual([
    ['companion_preferences', { record: true, autoUpload: false, retentionDays: 30 }],
    ['companion_set_storage', { sizeGb: 2, keepForever: true }],
  ])
  await change(value => (value.storage.keepForever = true))
  expect(screen.getByRole('combobox', { name: 'Keep games for' }).textContent).toBe("Don't delete")
})

test('returning to a limit confirms once and sets the days before enabling cleanup', async () => {
  await change(value => (value.storage.keepForever = true))
  render(() => <RecordingSettings />)
  expect((screen.getByRole('combobox', { name: 'Size limit' }) as HTMLButtonElement).disabled).toBe(true)
  await chooseDropdown(userEvent.setup(), 'Keep games for', '90 days')
  expect(native.invoke).not.toHaveBeenCalledWith('companion_preferences', expect.anything())
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: 'Delete 12 games (410 MB)?' })).getByRole('button', {
      name: 'Delete',
    }),
  )
  await waitFor(() =>
    expect(native.invoke).toHaveBeenCalledWith('companion_set_storage', { sizeGb: 2, keepForever: false }),
  )
  expect(
    native.invoke.mock.calls.filter(([cmd]) => ['companion_preferences', 'companion_set_storage'].includes(cmd)),
  ).toEqual([
    ['companion_preferences', { record: true, autoUpload: false, retentionDays: 90 }],
    ['companion_set_storage', { sizeGb: 2, keepForever: false }],
  ])
})

test('a failed days change leaves unlimited storage on', async () => {
  await change(value => (value.storage.keepForever = true))
  replies.companion_preferences = () => Promise.reject({ code: 'storage_failed' })
  render(() => <RecordingSettings />)
  await chooseDropdown(userEvent.setup(), 'Keep games for', '30 days')
  fireEvent.click(
    within(await screen.findByRole('dialog', { name: 'Delete 12 games (410 MB)?' })).getByRole('button', {
      name: 'Delete',
    }),
  )
  await screen.findByRole('alert')
  expect(native.invoke).not.toHaveBeenCalledWith('companion_set_storage', expect.anything())
})

test('smaller limits can be cancelled and unlimited storage needs no confirmation', async () => {
  await change(value => (value.storage.sizeGb = 10))
  render(() => <RecordingSettings />)
  for (const [label, value] of [
    ['Size limit', '5 GB'],
    ['Keep games for', '7 days'],
  ] as const) {
    await chooseDropdown(userEvent.setup(), label, value)
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }))
    flush()
  }
  expect(native.invoke).not.toHaveBeenCalledWith('companion_set_storage', expect.anything())
  expect(native.invoke).not.toHaveBeenCalledWith('companion_preferences', expect.anything())
  await chooseDropdown(userEvent.setup(), 'Keep games for', "Don't delete")
  expect(native.invoke).toHaveBeenCalledWith('companion_set_storage', { sizeGb: 10, keepForever: true })
})

test('the old copy button stays disabled while the recorder checks it', async () => {
  await change(value => Object.assign(value.storage, { oldFolder: 'D:/Old games', deletingOldCopy: true }))
  render(() => <RecordingSettings />)
  expect((screen.getByRole('button', { name: /Delete old copy/ }) as HTMLButtonElement).disabled).toBe(true)
})

test('the old copy is deleted only after confirmation and the control disappears with it', async () => {
  await change(value => Object.assign(value.storage, { oldFolder: 'D:/Old games', oldFolderBytes: 870_000_000 }))
  render(() => <RecordingSettings />)
  const open = () => fireEvent.click(screen.getByRole('button', { name: 'Delete old copy (870 MB)' }))
  expect(screen.queryByText('D:/Old games')).toBeNull()
  open()
  const dialog = await screen.findByRole('dialog', { name: 'Delete the old copy of your games?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
  flush()
  expect(native.invoke).not.toHaveBeenCalledWith('companion_delete_old_copy', undefined)
  replies.companion_delete_old_copy = async () => {
    current = state()
    return current
  }
  open()
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
  await waitFor(() => expect(screen.queryByRole('button', { name: /Delete old copy/ })).toBeNull())
  expect(native.invoke).toHaveBeenCalledWith('companion_delete_old_copy', undefined)
  expect(screen.getByText('C:/Example/archive')).toBeTruthy()
})

test('an unknown size is omitted and an old copy with different games is kept', async () => {
  await change(value => (value.storage.oldFolder = 'D:/Old games'))
  replies.companion_delete_old_copy = () => Promise.reject({ code: 'old_copy_differs' })
  render(() => <RecordingSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Delete old copy' }))
  fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete' }))
  expect((await screen.findByRole('alert')).textContent).toBe(
    'Some games aren’t in the new folder yet. CivUp kept the old copy.',
  )
  expect(screen.getByRole('button', { name: 'Delete old copy' })).toBeTruthy()
  await change(value => (value.storage.oldFolder = null))
  expect(screen.queryByRole('alert')).toBeNull()
})

test.each([
  ['civ', 'Close Civ VI to move your games.'],
  ['packing', 'CivUp is still packing your games.'],
  ['busy', 'CivUp is still using your games.'],
  [null, 'Moving your games…'],
] as const)('a move explains its current state (%s)', async (waiting, message) => {
  await change(value => Object.assign(value.storage, { movingTo: 'D:/Games', waiting }))
  render(() => <RecordingSettings />)
  expect(screen.getByText(message)).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy()
})

test('the current folder remains visible during a move and a failed move can be cancelled', async () => {
  await change(value =>
    Object.assign(value.storage, { custom: true, movingTo: 'D:/Games', moveError: 'storage_failed' }),
  )
  render(() => <RecordingSettings />)
  expect(screen.getByText('C:/Example/archive')).toBeTruthy()
  expect(screen.getByRole('alert').textContent).toContain('D:/Games')
  fireEvent.click(screen.getByRole('button', { name: 'Cancel' }))
  expect(native.invoke).toHaveBeenCalledWith('companion_cancel_archive_move', undefined)
  await change(value => (value.storage.custom = true))
  const reset = await screen.findByRole('button', { name: 'Use default' })
  await waitFor(() => expect(reset.matches(':disabled')).toBe(false))
  fireEvent.click(reset)
  expect(native.invoke).toHaveBeenCalledWith('companion_move_archive', { reset: true })
})

test('an imported name replaces Unknown even for an analysis without saves', async () => {
  saves([game({ id: 'named', name: 'Sunday practice', outside: true, saves: 0, reviewId: review, analysis: 'done' })])
  expect((await row('Sunday practice')).getByText('1v1')).toBeTruthy()
  expect(screen.queryByText('Unknown')).toBeNull()
})

test('practice comes from the companion even with several seats, and imports keep their title', async () => {
  saves([
    game({ id: 'solo', outside: true, practice: true, players: game({ id: 'x' }).players.slice(0, 1) }),
    game({ id: 'multi', outside: true, practice: true }),
    game({ id: 'import', name: 'Sunday game', outside: true, practice: true }),
    game({ id: 'other', outside: true, practice: false, analysis: 'done' }),
  ])
  for (const name of ['1 player', '2 players', 'Sunday game'])
    expect((await row(name)).getByText('Practice')).toBeTruthy()

  expect((await row('1v1')).getByText('Unknown')).toBeTruthy()
})

test('unlimited recordings ask for drive space when full', async () => {
  await change(value => {
    value.storage.keepForever = true
    value.issues = ['StorageFull']
  })
  saves()
  expect(await screen.findByText(/Free up drive space/)).toBeTruthy()
})
