import type { GameSettingsAgreement } from '@civup/game'
import { fireEvent, screen, waitFor, within } from '@solidjs/testing-library'
import userEvent from '@testing-library/user-event'
import { createSignal, flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vitest'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import { readPreference } from '../src/client/client/preferences'
import { renderUi as render } from './ui-fixtures'

const request = vi.hoisted(() => ({ post: vi.fn() }))
vi.mock('../src/client/lib/activity-request', () => ({ activityApiPost: request.post }))
const { GameSettingsPanel, emptyGameSettings, knownGameSettings } =
  await import('../src/client/client/GameSettingsPanel')
const base = () => ({
  mode: '2v2' as const,
  playerIds: ['player-a', 'player-b', 'player-c', 'player-d'],
  targetSize: 4,
  redDeath: false,
  host: false,
  lobbyId: 'lobby-a',
  userId: 'player-a',
  onSaved: vi.fn(),
})
beforeEach(() => request.post.mockReset().mockResolvedValue({ ok: true }))

test('nonhosts see only known settings and never a disabled editor or missing-value list', () => {
  const agreement: GameSettingsAgreement = {
    ...emptyGameSettings(),
    values: {
      speed: 'online',
      barbarians: false,
      seaLevel: 'low',
      ridges: 'classic',
      hutTypes: ['gold', 'faith'],
      mapType: 'standard',
      mapScript: 'pangaea',
    },
  }
  render(() => <GameSettingsPanel {...base()} agreement={agreement} />)
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByRole('spinbutton')).toBeNull()
  expect(screen.getByText('Classic')).toBeTruthy()
  expect(screen.getByText('2 types')).toBeTruthy()
  expect(screen.queryByText('Online')).toBeNull()
  expect(screen.queryByText('Disabled')).toBeNull()
  expect(screen.queryByText('Not recorded')).toBeNull()
  expect(screen.queryByText('Unavailable')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Save settings' })).toBeNull()
  expect(knownGameSettings(agreement.values)).not.toContain('mapScript')
})

test('empty nonhost settings have one explanation', () => {
  render(() => <GameSettingsPanel {...base()} />)
  expect(screen.getByText('The host has not added game settings.')).toBeTruthy()
  expect(screen.queryByRole('combobox')).toBeNull()
})

test('host custom controls save explicit changes and preserve untouched values', async () => {
  const user = userEvent.setup()
  const props = { ...base(), host: true }
  render(() => (
    <GameSettingsPanel
      {...props}
      agreement={{ ...emptyGameSettings(), revision: 3, values: { seaLevel: 'low', barbarians: false } }}
    />
  ))
  await user.click(screen.getByRole('button', { name: 'Edit settings' }))
  const region = screen.getByRole('region', { name: 'Game settings' })
  expect(region.querySelector('select')).toBeNull()
  const save = within(region).getByRole('button', { name: 'Save settings' })
  expect(save.matches(':disabled')).toBe(true)
  expect(screen.queryByRole('combobox', { name: 'Game speed' })).toBeNull()
  const ridges = screen.getByRole('combobox', { name: 'Ridge style' })
  vi.spyOn(ridges, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
  await user.click(ridges)
  await user.click(await screen.findByRole('option', { name: 'Classic' }))
  await user.click(save)
  await waitFor(() =>
    expect(request.post).toHaveBeenCalledWith(
      '/api/lobby/2v2/config',
      expect.objectContaining({
        lobbyId: 'lobby-a',
        userId: 'player-a',
        gameSettings: expect.objectContaining({
          revision: 4,
          values: { seaLevel: 'low', barbarians: false, ridges: 'classic' },
        }),
      }),
    ),
  )
  expect(props.onSaved).toHaveBeenCalledOnce()
})

test('the host picks a preset, overrides one setting and resets to the preset', async () => {
  const user = userEvent.setup()
  render(() => <GameSettingsPanel {...base()} host agreement={createDefaultGameSettingsAgreement()} />)
  expect(screen.getByText('PPL')).toBeTruthy()
  expect(screen.queryByText('Changed')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Edit settings' }))
  const select = screen.getByRole('combobox', { name: 'Preset' })
  vi.spyOn(select, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 220, 34))
  await user.click(select)
  await user.click(await screen.findByRole('option', { name: 'CPL G.O.A.T' }))
  expect(screen.queryByText('Changed')).toBeNull()
  fireEvent.input(screen.getByRole('slider', { name: 'Disasters' }), { target: { value: '4' } })
  await waitFor(() => expect(screen.getByText('Changed')).toBeTruthy())
  await user.click(screen.getByRole('button', { name: 'Reset to preset' }))
  expect(screen.queryByText('Changed')).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() =>
    expect(request.post).toHaveBeenCalledWith(
      '/api/lobby/2v2/config',
      expect.objectContaining({
        gameSettings: expect.objectContaining({
          preset: { id: 'cpl-goat', revision: 1 },
          values: expect.objectContaining({ ridges: 'standard', disasterLevel: 2, settlerCapture: 'capture' }),
        }),
      }),
    ),
  )
  expect(readPreference('lobby-preset')).toBe('cpl-goat')
})

test('the host chooses hut types from the Huts popover and saves them in a stable order', async () => {
  const user = userEvent.setup()
  const props = { ...base(), host: true }
  render(() => (
    <GameSettingsPanel {...props} agreement={{ ...emptyGameSettings(), values: { hutTypes: ['gold', 'builders'] } }} />
  ))
  await user.click(screen.getByRole('button', { name: 'Edit settings' }))
  expect(screen.getByText('2 types')).toBeTruthy()
  await user.click(screen.getByRole('button', { name: 'Choose hut types' }))
  await user.click(await screen.findByRole('switch', { name: 'Civics' }))
  await user.click(screen.getByRole('switch', { name: 'Builders' }))
  await user.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() =>
    expect(request.post).toHaveBeenCalledWith(
      '/api/lobby/2v2/config',
      expect.objectContaining({
        gameSettings: expect.objectContaining({ values: { hutTypes: ['civics', 'gold'] } }),
      }),
    ),
  )
})

test('Red Death does not expose standard game settings', async () => {
  const user = userEvent.setup()
  render(() => <GameSettingsPanel {...base()} host redDeath />)
  await user.click(screen.getByRole('button', { name: 'Edit settings' }))
  expect(screen.queryByRole('combobox', { name: 'Game speed' })).toBeNull()
  expect(screen.getByRole('combobox', { name: 'Match type' })).toBeTruthy()
})

test('a lobby refresh preserves focused edits until the settings actually change', async () => {
  const user = userEvent.setup()
  const initial = { ...base(), host: true, agreement: { ...emptyGameSettings(), values: { seaLevel: 'low' } } }
  const [lobby, update] = createSignal(initial)
  render(() => <GameSettingsPanel {...lobby()} />)
  await user.click(screen.getByRole('button', { name: 'Edit settings' }))
  const sea = screen.getByRole('textbox', { name: 'Sea level' }) as HTMLInputElement
  const save = screen.getByRole('button', { name: 'Save settings' })
  await user.clear(sea)
  await user.type(sea, 'high')
  update({ ...initial, agreement: structuredClone(initial.agreement), playerIds: ['player-a', 'player-b'] })
  flush()
  expect(document.activeElement).toBe(sea)
  expect(sea.value).toBe('high')
  expect(save.matches(':disabled')).toBe(false)
  update({ ...initial, agreement: { ...initial.agreement, revision: initial.agreement.revision + 1 } })
  flush()
  expect(sea.value).toBe('low')
  expect(save.matches(':disabled')).toBe(true)
})

test('losing host ownership drops unsaved edits instead of showing them as lobby settings', async () => {
  const user = userEvent.setup()
  const [host, setHost] = createSignal(true)
  render(() => (
    <GameSettingsPanel {...base()} host={host()} agreement={{ ...emptyGameSettings(), values: { seaLevel: 'low' } }} />
  ))
  await user.click(screen.getByRole('button', { name: 'Edit settings' }))
  const sea = screen.getByRole('textbox', { name: 'Sea level' })
  await user.clear(sea)
  await user.type(sea, 'high')
  setHost(false)
  flush()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByText('low')).toBeTruthy()
  expect(screen.queryByText('high')).toBeNull()
  expect(request.post).not.toHaveBeenCalled()
})

test('a Ranked lobby applies the Ranked values itself and stays eligible while seats are empty', async () => {
  const user = userEvent.setup()
  const agreement = createDefaultGameSettingsAgreement({ playType: 'ranked' })
  render(() => <GameSettingsPanel {...base()} host playerIds={['player-a', 'player-b']} agreement={agreement} />)
  expect(screen.getByText('Settings meet the Ranked rules.')).toBeTruthy()
  expect(screen.queryByText('These settings are not eligible for Ranked.')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Fix settings' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Edit settings' }))
  const cityStates = screen.getByRole('spinbutton', { name: 'City-state count' }) as HTMLInputElement
  expect(cityStates.value).toBe('6')
  expect(cityStates.disabled).toBe(true)
  expect(screen.getByRole('combobox', { name: 'Map size' }).matches(':disabled')).toBe(true)
  fireEvent.input(screen.getByRole('slider', { name: 'Disasters' }), { target: { value: '2' } })
  await user.click(screen.getByRole('button', { name: 'Save settings' }))
  await waitFor(() =>
    expect(request.post).toHaveBeenCalledWith(
      '/api/lobby/2v2/config',
      expect.objectContaining({
        gameSettings: expect.objectContaining({
          playType: 'ranked',
          values: expect.objectContaining({ cityStateCount: 6, mapSize: 'tiny', scoreVictory: true }),
        }),
      }),
    ),
  )
})
