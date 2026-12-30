import type { ComponentAction, ComponentResult, Installation } from '../src/client/platform/companion'
import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { ComponentSettings } from '../src/client/client/ComponentSettings'
import { OverlaySettings } from '../src/client/client/OverlaySettings'
import { ModCheckPanel } from '../src/client/components/mod-check/ModCheck'

const native = vi.hoisted(() => ({
  component: vi.fn(),
  bgeAuto: vi.fn(),
  chooseGame: vi.fn(),
  setRunning: (_running: boolean) => {},
  setFolder: (_folder: string | null) => {},
  update: () => {},
  check: vi.fn(),
  error: null as string | null,
}))
vi.mock('../src/client/platform/desktop-platform', () => ({ isDesktop: () => true }))
vi.mock('../src/client/client/CompanionFeedback', () => ({ GameFeedback: () => null }))
vi.mock('../src/client/client/GameConnectionSettings', () => ({ GameConnectionSettings: () => null }))
vi.mock('../src/client/platform/mod-check', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/client/platform/mod-check')>()),
  runModCheck: native.check,
  localCheck: () => ({ installation: selected, mods: null, logging: true, checkedAt: 0, release: null }),
}))
vi.mock('../src/client/platform/companion', () => {
  const [running, setRunning] = createSignal(false)
  const [folder, setFolder] = createSignal<string | null>(null)
  const [version, setVersion] = createSignal(0)
  native.setRunning = setRunning
  native.setFolder = setFolder
  native.update = () => setVersion(value => value + 1)
  return {
    companion: { component: native.component, chooseGame: native.chooseGame, bgeAuto: native.bgeAuto },
    companionBusy: () => false,
    componentOperationBusy: () => false,
    companionError: () => native.error,
    companionState: () => ({
      componentBusy: false,
      preferences: { gameFolder: folder() },
      game: { version: version(), gameRunning: running(), connected: running(), dllVersion: '0.16.2' },
    }),
  }
})
const installation: Installation = {
  gameDir: 'C:/Games/Example',
  state: 'unmanaged',
  installedVersion: null,
  recordedVersion: null,
  recoveryPending: false,
  originalsVerified: false,
  update: 'unknown',
  files: [
    { name: 'BGD_GameCore_XP2.dll', state: 'missing' },
    { name: 'winmm.dll', state: 'missing' },
  ],
}
const unrecorded: Installation = {
  ...installation,
  files: [
    { name: 'BGD_GameCore_XP2.dll', state: 'installed' },
    { name: 'winmm.dll', state: 'missing' },
  ],
}
const release = { id: 'example-release', version: '1.2.0', downloaded: false, gameCompatibilityVerified: true }
let selected = installation
const select = (value: Installation) => {
  selected = value
  native.chooseGame.mockResolvedValue({ installation: value })
}
beforeEach(() => {
  native.setRunning(false)
  native.setFolder(null)
  native.check.mockReset().mockImplementation(async () => ({ installation: selected }))
  native.error = null
  native.chooseGame.mockReset()
  select(installation)
  native.component.mockReset().mockImplementation(async (action: ComponentAction): Promise<ComponentResult> => {
    if (action.kind === 'detect')
      return { detection: { candidates: [{ gameDir: installation.gameDir, steamLibrary: 'C:/Games' }], issues: [] } }
    if (action.kind === 'check') return { release, installation: selected }
    if (action.kind === 'download') return { release: { ...release, downloaded: true } }
    if (action.kind === 'install') {
      return {
        completed: true,
        installation: { ...installation, state: 'installed', installedVersion: release.version, update: 'current' },
      }
    }
    return { installation }
  })
})

test('automatic BGE updates default on and can be turned off in game settings', () => {
  render(() => <OverlaySettings />)
  const toggle = screen.getByRole('switch', { name: 'Update BGE automatically' })
  expect(toggle.getAttribute('aria-checked')).toBe('true')
  fireEvent.click(toggle)
  expect(native.bgeAuto).toHaveBeenCalledWith(false)
})

test('the BGE row offers Update for an official pair installed without an ownership record', async () => {
  selected = { ...installation, installedByHand: true, installedVersion: '1.0.0', update: 'available' }
  render(() => <ModCheckPanel />)
  expect(await screen.findByText('1.0.0')).toBeTruthy()
  expect(screen.queryByText('Custom build')).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Update' }))
  await waitFor(() => expect(native.component).toHaveBeenCalledWith({ kind: 'update', release_id: release.id }))
})

test.each([false, true])(
  'custom BGE replacement requires confirmation, installed by hand: %s',
  async installedByHand => {
    selected = {
      ...installation,
      state: installedByHand ? 'unmanaged' : 'repair_required',
      installedByHand,
      installedVersion: '1.0.0',
      customBuild: true,
    }
    render(() => (
      <>
        <ModCheckPanel />
        <ComponentSettings />
      </>
    ))
    expect(await screen.findByText('Custom build')).toBeTruthy()
    expect(screen.getByText('1.0.0')).toBeTruthy()
    expect(screen.queryByText('BGE files need repair.')).toBeNull()
    const button = screen.getByRole('button', { name: 'Replace with official BGE' })
    native.setRunning(true)
    flush()
    expect(button).toHaveProperty('disabled', true)
    native.setRunning(false)
    flush()
    fireEvent.click(button)
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    flush()
    expect(native.component).not.toHaveBeenCalled()
    fireEvent.click(button)
    const confirmation = await screen.findByRole('dialog')
    fireEvent.click(within(confirmation).getByRole('button', { name: 'Replace with official BGE' }))
    await waitFor(() =>
      expect(native.component).toHaveBeenCalledWith({
        kind: 'replace',
        release_id: release.id,
        game_dir: selected.gameDir,
      }),
    )
  },
)

test('component setup progresses from detection and folder selection to download and install', async () => {
  render(() => <ComponentSettings />)
  expect(screen.queryByRole('button', { name: 'Remove BGE' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Recover interrupted change' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Find game' }))
  await waitFor(() => expect(native.component).toHaveBeenCalledWith({ kind: 'detect' }))
  expect(await screen.findByText('C:/Games/Example')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
  await screen.findByRole('button', { name: 'Check for updates' })
  fireEvent.click(screen.getByRole('button', { name: 'Check for updates' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  await waitFor(() =>
    expect(native.component).toHaveBeenCalledWith({
      kind: 'install',
      release_id: release.id,
      acknowledge_unverified_originals: false,
    }),
  )
  expect(screen.queryByRole('switch')).toBeNull()
  expect(await screen.findByRole('button', { name: 'Remove BGE' })).toBeTruthy()
})

test('installing over BGE files that CivUp did not record needs confirmation', async () => {
  select(unrecorded)
  render(() => <ComponentSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  flush()
  expect(screen.getByRole('button', { name: 'Install' })).toHaveProperty('disabled', true)
  expect(native.component.mock.calls.some(([action]) => action.kind === 'install')).toBe(false)
  fireEvent.click(screen.getByRole('switch'))
  flush()
  fireEvent.click(screen.getByRole('button', { name: 'Install' }))
  await waitFor(() =>
    expect(native.component).toHaveBeenCalledWith({
      kind: 'install',
      release_id: release.id,
      acknowledge_unverified_originals: true,
    }),
  )
  expect(await screen.findByRole('button', { name: 'Remove BGE' })).toBeTruthy()
})

test('an install refused for missing confirmation asks for it', async () => {
  render(() => <ComponentSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
  native.component.mockImplementationOnce(async () => {
    native.error = 'component_consent_required'
    return undefined
  })
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  expect(await screen.findByRole('switch')).toBeTruthy()
})

test.each([
  { state: 'recovery_required', recoveryPending: false },
  { state: 'installed', recoveryPending: true },
] as const)('recovery is driven by either native signal: %s', async recovery => {
  native.chooseGame.mockResolvedValue({
    installation: { ...installation, ...recovery },
  })
  render(() => <ComponentSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
  const recover = await screen.findByRole('button', { name: 'Recover interrupted change' })
  expect(screen.queryByRole('button', { name: 'Remove BGE' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Check for updates' })).toBeNull()
  native.setRunning(true)
  flush()
  expect(recover).toHaveProperty('disabled', true)
  expect(screen.getByText('Close Civ to change BGE.')).toBeTruthy()
  native.setRunning(false)
  flush()
  fireEvent.click(recover)
  await waitFor(() => expect(native.component).toHaveBeenCalledWith({ kind: 'recover' }))
})

test('changing folders clears the old release selection and install acknowledgment', async () => {
  select(unrecorded)
  render(() => <ComponentSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Install' }))
  flush()
  fireEvent.click(screen.getByRole('switch'))
  flush()
  native.chooseGame.mockResolvedValue({ installation: { ...installation, gameDir: 'C:/Games/Other' } })
  fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
  await screen.findByText('C:/Games/Other')
  expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
})

test.each([false, true])('managed repair offers update without fresh-install consent, cached: %s', async downloaded => {
  const damaged: Installation = {
    ...installation,
    state: 'repair_required',
    recordedVersion: '1.0',
    update: 'repair_required',
  }
  native.chooseGame.mockResolvedValue({ installation: damaged })
  native.component.mockImplementation(async (action: ComponentAction) => {
    if (action.kind === 'check') return { installation: damaged, release: { ...release, downloaded } }
    if (action.kind === 'download') return { release: { ...release, downloaded: true } }
    if (action.kind === 'update')
      return { completed: true, installation: { ...damaged, state: 'installed', update: 'current' } }
    return undefined
  })
  render(() => <ComponentSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
  if (!downloaded) fireEvent.click(await screen.findByRole('button', { name: 'Download' }))
  const update = await screen.findByRole('button', { name: 'Update' })
  expect(screen.getByRole('button', { name: 'Remove BGE' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Recover interrupted change' })).toBeNull()
  fireEvent.click(update)
  await waitFor(() => expect(native.component).toHaveBeenCalledWith({ kind: 'update', release_id: release.id }))
  expect(native.component.mock.calls.some(([action]) => action.kind === 'install')).toBe(false)
})

test('native repair rejection keeps the managed state without claiming success or offering fresh install', async () => {
  const damaged: Installation = {
    ...installation,
    state: 'repair_required',
    recordedVersion: '1.0',
    update: 'repair_required',
  }
  native.chooseGame.mockResolvedValue({ installation: damaged })
  native.component
    .mockResolvedValueOnce({ installation: damaged, release: { ...release, downloaded: true } })
    .mockResolvedValueOnce(undefined)
  render(() => <ComponentSettings />)
  fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Update' }))
  await waitFor(() => expect(native.component).toHaveBeenCalledWith({ kind: 'update', release_id: release.id }))
  flush()
  expect(screen.getByRole('button', { name: 'Remove BGE' })).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  expect(screen.queryByRole('switch')).toBeNull()
  expect(screen.queryByText('The DLL change completed.')).toBeNull()
})

test.each(['current', 'older_release'] as const)(
  'a %s release does not offer a redundant download or blocked update',
  async update => {
    const managed: Installation = { ...installation, state: 'installed', installedVersion: '2.0', update }
    native.chooseGame.mockResolvedValue({ installation: managed })
    native.component.mockResolvedValue({ installation: managed, release })
    render(() => <ComponentSettings />)
    fireEvent.click(screen.getByRole('button', { name: 'Choose Civilization VI folder' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Check for updates' }))
    await screen.findByText('No newer version is available.')
    expect(screen.queryByRole('button', { name: 'Download' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'Update' })).toBeNull()
    expect(screen.getByRole('button', { name: 'Remove BGE' })).toBeTruthy()
  },
)

test('a configured game folder does not flash a request to choose one during inspection', async () => {
  native.setFolder('C:/Games/Example')
  flush()
  let finish!: () => void
  native.check.mockImplementationOnce(
    () =>
      new Promise(resolve => {
        finish = () => resolve({ installation: selected })
      }),
  )
  render(() => <ComponentSettings />)
  await waitFor(() => expect(native.check).toHaveBeenCalledOnce())
  expect(screen.queryByText('Find Civ or choose its installation folder.')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Find game' })).toBeNull()
  finish()
  await screen.findByText('C:/Games/Example')
})

test('game updates with the same folder inspect it only once', async () => {
  native.setFolder('C:/Games/Example')
  flush()
  render(() => <ComponentSettings />)
  await screen.findByText('C:/Games/Example')
  for (let i = 0; i < 10; i++) {
    native.update()
    flush()
  }
  expect(native.check).toHaveBeenCalledTimes(1)
  native.setFolder('C:/Games/Other')
  flush()
  expect(native.check).toHaveBeenCalledTimes(2)
})

test('BGE copied in by hand shows as installed, with the version of the running game', async () => {
  select({
    ...unrecorded,
    gameDir: '\\\\?\\C:\\Games\\Example',
    installedByHand: true,
  })
  native.setFolder(selected.gameDir)
  flush()
  render(() => <ComponentSettings />)
  expect(await screen.findByText('Installed BGE')).toBeTruthy()
  expect(screen.getByText('C:\\Games\\Example')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Install' })).toBeNull()
  native.setRunning(true)
  flush()
  expect(screen.getByText(/0\.16\.2/)).toBeTruthy()
})
