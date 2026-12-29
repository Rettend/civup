import { fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { createSignal, flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { chooseMotion, motionPreference } from '../src/client/client/preferences'
import { Button } from '../src/client/components/ui/Button'
import { Dropdown } from '../src/client/components/ui/Dropdown'
import { floatingPosition } from '../src/client/components/ui/floating-position'
import { IconButton } from '../src/client/components/ui/IconButton'
import { SearchField } from '../src/client/components/ui/SearchField'
import { Slider } from '../src/client/components/ui/Slider'
import { Tabs } from '../src/client/components/ui/Tabs'
import { TextInput } from '../src/client/components/ui/TextInput'
import { Tooltip } from '../src/client/components/ui/Tooltip'
import { UiScaleMenu } from '../src/client/components/ui/UiScaleMenu'

test('tooltip follows focus, describes the trigger, and consumes only the first Escape', async () => {
  const escape = vi.fn()
  render(() => (
    <div onKeyDown={escape}>
      <IconButton label="Mute microphone" tooltip="The host muted you" aria-pressed="false">
        <span>mic</span>
      </IconButton>
    </div>
  ))
  const button = screen.getByRole('button', { name: 'Mute microphone' })
  expect(button.hasAttribute('title')).toBe(false)
  fireEvent.focusIn(button)
  const tip = await screen.findByRole('tooltip')
  expect(button.getAttribute('aria-describedby')).toBe(tip.id)
  expect(tip.parentElement).not.toBe(button.parentElement)
  fireEvent.keyDown(button, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull())
  expect(escape).not.toHaveBeenCalled()
  fireEvent.keyDown(button, { key: 'Escape' })
  expect(escape).toHaveBeenCalledOnce()
  fireEvent.focusOut(button)
  fireEvent.focusIn(button)
  expect(await screen.findByRole('tooltip')).toBeTruthy()
})

test('tooltip stays open when the pointer crosses onto it and preserves other descriptions', async () => {
  render(() => (
    <Tooltip content="Player name" describedBy="existing">
      {trigger => <button {...trigger}>Avatar</button>}
    </Tooltip>
  ))
  const button = screen.getByRole('button', { name: 'Avatar' })
  fireEvent.pointerEnter(button.parentElement!)
  const tip = await screen.findByRole('tooltip')
  vi.useFakeTimers()
  expect(button.getAttribute('aria-describedby')).toBe(`existing ${tip.id}`)
  fireEvent.pointerLeave(button.parentElement!)
  fireEvent.pointerEnter(tip)
  vi.advanceTimersByTime(100)
  flush()
  expect(screen.getByRole('tooltip')).toBe(tip)
  fireEvent.pointerLeave(tip)
  vi.advanceTimersByTime(100)
  flush()
  expect(screen.queryByRole('tooltip')).toBeNull()
})

test('floating surfaces flip away from edges and convert zoomed viewport coordinates once', () => {
  const position = floatingPosition(
    { left: 400, right: 440, top: 100, bottom: 140, width: 40, height: 40 },
    { width: 80, height: 40 },
    { width: 500, height: 300 },
    'right',
    2,
  )
  expect(position).toEqual({ side: 'left', left: 152, top: 50 })
  const edge = floatingPosition(
    { left: 0, right: 20, top: 0, bottom: 20, width: 20, height: 20 },
    { width: 100, height: 40 },
    { width: 200, height: 120 },
    'top',
  )
  expect(edge.side).toBe('bottom')
  expect(edge.left).toBe(8)
  expect(edge.top).toBe(28)
})

test('a card beside its anchor is shortened when no side has room, and never covers the anchor', () => {
  const anchor = { left: 100, right: 400, top: 200, bottom: 280, width: 300, height: 80 }
  const size = { width: 320, height: 340 }
  const beside = { align: 'start', keepClear: true } as const
  const roomy = floatingPosition(anchor, size, { width: 1360, height: 900 }, 'right', 1, beside)
  expect(roomy).toEqual({ side: 'right', left: 408, top: 200 })
  const tight = floatingPosition(anchor, size, { width: 520, height: 540 }, 'right', 1, beside)
  expect(tight.side).toBe('bottom')
  expect(tight.top).toBe(288)
  expect(tight.top + tight.maxHeight!).toBeLessThanOrEqual(532)
})

test('an open tooltip repositions when UI scale changes without a window resize', async () => {
  let scale = 1
  document.body.style.zoom = '1'
  render(() => (
    <Tooltip content="Settings" side="right">
      {trigger => <button {...trigger}>Settings</button>}
    </Tooltip>
  ))
  const button = screen.getByRole('button', { name: 'Settings' })
  vi.spyOn(button.parentElement!, 'getBoundingClientRect').mockImplementation(
    () => new DOMRect(400 * scale, 100 * scale, 40 * scale, 40 * scale),
  )
  fireEvent.focusIn(button)
  flush()
  const tip = screen.getByRole('tooltip', { hidden: true })
  vi.spyOn(tip, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 80 * scale, 20 * scale))
  try {
    await waitFor(() => expect(tip.style.left).toBe('448px'))
    scale = 2
    document.body.style.zoom = '2'
    await waitFor(() => expect(tip.style.left).toBe('312px'))
    expect(tip.dataset.side).toBe('left')
  } finally {
    document.body.style.removeProperty('zoom')
  }
})

test('select arrows preview enabled options and commit only on Enter without reopening', async () => {
  const changed = vi.fn()
  render(() => (
    <Dropdown
      label="Mode"
      value="duel"
      options={[
        { value: 'duel', label: 'Duel' },
        { value: 'disabled', label: 'Unavailable format', disabled: true },
        { value: 'teamers', label: 'Teamers' },
      ]}
      onChange={changed}
    />
  ))
  const combo = screen.getByRole('combobox', { name: 'Mode' })
  vi.spyOn(combo, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 200, 34))
  fireEvent.keyDown(combo, { key: 'ArrowDown' })
  await screen.findByRole('listbox')
  fireEvent.keyDown(combo, { key: 'ArrowDown' })
  flush()
  expect(combo.getAttribute('aria-activedescendant')).toBe(screen.getByRole('option', { name: 'Teamers' }).id)
  expect(changed).not.toHaveBeenCalled()
  fireEvent.keyDown(combo, { key: 'Enter' })
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  expect(changed).toHaveBeenCalledExactlyOnceWith('teamers')
  expect(combo.getAttribute('aria-expanded')).toBe('false')
})

test('select rejects disabled options, closes outside, and Escape does not close its surrounding panel', async () => {
  const changed = vi.fn()
  const escape = vi.fn()
  render(() => (
    <div onKeyDown={escape}>
      <Dropdown
        ariaLabel="Choice"
        options={[
          { value: 'a', label: 'A', disabled: true },
          { value: 'b', label: 'B' },
        ]}
        onChange={changed}
      />
    </div>
  ))
  const combo = screen.getByRole('combobox')
  vi.spyOn(combo, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 200, 34))
  fireEvent.click(combo)
  fireEvent.click(await screen.findByRole('option', { name: 'A' }))
  expect(changed).not.toHaveBeenCalled()
  fireEvent.keyDown(combo, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  expect(escape).not.toHaveBeenCalled()
  fireEvent.click(combo)
  await screen.findByRole('listbox')
  fireEvent.pointerDown(document.body)
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
})

test('select keeps working when scrollIntoView returns a promise, as Chromium does', async () => {
  // Effects treat a returned value as cleanup, so a returned promise used to halt every update after the first hover.
  vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(() => Promise.resolve() as unknown as void)
  const changed = vi.fn()
  render(() => {
    const [value, setValue] = createSignal('ffa')
    return (
      <Dropdown
        label="Game Mode"
        value={value()}
        options={[
          { value: 'ffa', label: 'FFA' },
          { value: 'duel', label: 'Duel' },
          { value: '2v2', label: '2v2' },
        ]}
        onChange={next => {
          changed(next)
          setValue(next)
        }}
      />
    )
  })
  const combo = screen.getByRole('combobox', { name: 'Game Mode' })
  vi.spyOn(combo, 'getBoundingClientRect').mockReturnValue(new DOMRect(20, 20, 200, 34))
  fireEvent.click(combo)
  await screen.findByRole('listbox')
  fireEvent.pointerMove(screen.getByRole('option', { name: 'Duel' }))
  flush()
  expect(screen.getByRole('option', { name: 'Duel' }).dataset.active).toBe('true')
  expect(screen.getByRole('option', { name: 'FFA' }).dataset.active).toBeUndefined()
  fireEvent.pointerMove(screen.getByRole('option', { name: '2v2' }))
  flush()
  expect(screen.getByRole('option', { name: '2v2' }).dataset.active).toBe('true')
  fireEvent.click(screen.getByRole('option', { name: '2v2' }))
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  expect(changed).toHaveBeenCalledExactlyOnceWith('2v2')
  expect(combo.textContent).toContain('2v2')
  fireEvent.click(combo)
  await screen.findByRole('listbox')
  fireEvent.pointerMove(screen.getByRole('option', { name: 'Duel' }))
  flush()
  fireEvent.pointerDown(document.body)
  await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull())
  expect(combo.getAttribute('aria-expanded')).toBe('false')
  expect(changed).toHaveBeenCalledOnce()
})

test('segmented filters support keyboard selection and fields retain input and clamp behavior', () => {
  const changed = vi.fn()
  render(() => (
    <Tabs
      ariaLabel="Inbox filter"
      value="all"
      options={[
        { value: 'all', label: 'All' },
        { value: 'unread', label: 'Unread' },
      ]}
      onChange={changed}
    />
  ))
  fireEvent.keyDown(screen.getByRole('button', { name: 'All' }), { key: 'ArrowRight' })
  expect(changed).toHaveBeenCalledWith('unread')
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Unread' }))
  const input = vi.fn()
  const clamped = vi.fn()
  render(() => <TextInput label="Timer" type="number" value="10" min="1" max="30" onInput={input} onClamp={clamped} />)
  const field = screen.getByRole('spinbutton', { name: 'Timer' }) as HTMLInputElement
  fireEvent.input(field, { target: { value: '42' } })
  fireEvent.blur(field)
  expect(field.value).toBe('30')
  expect(clamped).toHaveBeenCalledWith({ previousValue: '42', nextValue: '30' })
  expect(input).toHaveBeenCalledTimes(2)
  render(() => <SearchField label="Search" value="" />)
  expect(screen.getByRole('searchbox', { name: 'Search' })).toBeTruthy()
})

test('volume previews and commits are separate and buttons never accidentally submit a form', () => {
  const input = vi.fn()
  const change = vi.fn()
  const submit = vi.fn((event: SubmitEvent) => event.preventDefault())
  render(() => (
    <>
      <Slider ariaLabel="Player volume" value={100} min={0} max={200} onInput={input} onChange={change} />
      <form onSubmit={submit}>
        <Button variant="secondary">Refresh</Button>
        <Button variant="primary" type="submit">
          Save
        </Button>
      </form>
    </>
  ))
  const slider = screen.getByRole('slider')
  fireEvent.input(slider, { target: { value: '120' } })
  expect(input).toHaveBeenCalledWith(120)
  expect(change).not.toHaveBeenCalled()
  fireEvent.change(slider, { target: { value: '120' } })
  expect(change).toHaveBeenCalledWith(120)
  expect((screen.getByRole('button', { name: 'Refresh' }) as HTMLButtonElement).type).toBe('button')
  expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).type).toBe('submit')
})

test('the scale dialog lets players turn animations on or off regardless of the system setting', async () => {
  render(() => <UiScaleMenu />)
  fireEvent.click(screen.getByRole('button', { name: 'UI Scale' }))
  const animations = await screen.findByRole('group', { name: 'Animations' })
  const option = (name: string) => within(animations).getByRole('button', { name })
  expect(option('System').getAttribute('aria-pressed')).toBe('true')

  fireEvent.click(option('On'))
  flush()
  expect(motionPreference()).toBe('full')
  expect(document.documentElement.dataset.motion).toBe('full')
  expect(option('On').getAttribute('aria-pressed')).toBe('true')

  fireEvent.click(option('Off'))
  flush()
  expect(motionPreference()).toBe('reduced')
  expect(document.documentElement.dataset.motion).toBe('reduced')

  chooseMotion('system')
  flush()
})

test('scale controls have no tooltips and Escape closes the scale dialog', async () => {
  render(() => <UiScaleMenu />)
  const button = screen.getByRole('button', { name: 'UI Scale' })
  fireEvent.focusIn(button)
  fireEvent.click(button)
  const dialog = await screen.findByRole('dialog', { name: 'UI scale settings' })
  expect(dialog.querySelector('[title]')).toBeNull()
  fireEvent.focusOut(button)
  const increase = screen.getByRole('button', { name: 'Increase UI scale' })
  fireEvent.focusIn(increase)
  expect(screen.queryByRole('tooltip', { hidden: true })).toBeNull()
  fireEvent.keyDown(increase, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
})
