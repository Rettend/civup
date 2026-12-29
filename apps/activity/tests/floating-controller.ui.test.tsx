import { fireEvent, render, screen } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vite-plus/test'
import { HoverPopover } from '../src/client/components/stats/HoverPopover'
import { createFloatingController } from '../src/client/components/ui/floating-controller'
import { IconButton } from '../src/client/components/ui/IconButton'
import { Tooltip } from '../src/client/components/ui/Tooltip'

function surface(name: string, opened: string[]) {
  const anchor = document.createElement('button')
  const floating = document.createElement('div')
  document.body.appendChild(anchor)
  const state = {
    anchor,
    floating,
    open: false,
    instant: false,
    surface: {
      setOpen(value: boolean, instant: boolean) {
        state.open = value
        state.instant = instant
        if (value) {
          document.body.appendChild(floating)
          opened.push(name)
        } else {
          floating.remove()
        }
      },
      anchor: () => anchor,
      floating: () => (state.open ? floating : undefined),
    },
  }
  return state
}

describe('floating controller', () => {
  let opened: string[]
  beforeEach(() => {
    vi.useFakeTimers()
    opened = []
  })
  afterEach(() => {
    vi.useRealTimers()
    document.body.replaceChildren()
  })

  test('opens after the hover delay and not when the pointer passes through', () => {
    const controller = createFloatingController()
    const a = surface('a', opened)
    const handle = controller.register(a.surface)
    handle.pointerEnter()
    vi.advanceTimersByTime(300)
    handle.pointerLeave()
    vi.advanceTimersByTime(1000)
    expect(opened).toEqual([])
    handle.pointerEnter()
    vi.advanceTimersByTime(499)
    expect(a.open).toBe(false)
    vi.advanceTimersByTime(1)
    expect(a.open).toBe(true)
    expect(a.instant).toBe(false)
  })

  test('only one is open, and a neighbour opens at once while warm', () => {
    const controller = createFloatingController()
    const a = surface('a', opened)
    const b = surface('b', opened)
    const first = controller.register(a.surface)
    const second = controller.register(b.surface)
    first.pointerEnter()
    vi.advanceTimersByTime(500)
    first.pointerLeave()
    second.pointerEnter()
    expect(a.open).toBe(false)
    expect(b.open).toBe(true)
    expect(b.instant).toBe(true)
    // Shortly after closing, the next trigger still opens at once.
    second.pointerLeave()
    vi.advanceTimersByTime(100)
    expect(b.open).toBe(false)
    vi.advanceTimersByTime(250)
    first.pointerEnter()
    expect(a.open).toBe(true)
    // After the warm window the delay applies again.
    first.pointerLeave()
    vi.advanceTimersByTime(100 + 301)
    second.pointerEnter()
    expect(b.open).toBe(false)
    vi.advanceTimersByTime(500)
    expect(b.open).toBe(true)
  })

  test('closes after a short grace period and stays open while the pointer is on the surface', () => {
    const controller = createFloatingController()
    const a = surface('a', opened)
    const handle = controller.register(a.surface)
    handle.pointerEnter()
    vi.advanceTimersByTime(500)
    handle.pointerLeave()
    vi.advanceTimersByTime(60)
    handle.pointerEnter()
    vi.advanceTimersByTime(1000)
    expect(a.open).toBe(true)
    handle.pointerLeave()
    vi.advanceTimersByTime(99)
    expect(a.open).toBe(true)
    vi.advanceTimersByTime(1)
    expect(a.open).toBe(false)
  })

  test('a press, scroll, window blur or Escape closes it, and a press keeps it closed until the pointer leaves', () => {
    const controller = createFloatingController()
    const a = surface('a', opened)
    const handle = controller.register(a.surface)
    handle.pointerEnter()
    vi.advanceTimersByTime(500)
    fireEvent.pointerDown(a.anchor)
    expect(a.open).toBe(false)
    handle.pointerEnter()
    vi.advanceTimersByTime(1000)
    expect(a.open).toBe(false)
    handle.pointerLeave()
    handle.pointerEnter()
    vi.advanceTimersByTime(500)
    expect(a.open).toBe(true)

    fireEvent.scroll(window)
    expect(a.open).toBe(false)
    handle.pointerLeave()
    handle.pointerEnter()
    // Scrolling ends the warm window too.
    expect(a.open).toBe(false)
    vi.advanceTimersByTime(500)
    expect(a.open).toBe(true)

    fireEvent.blur(window)
    expect(a.open).toBe(false)
    handle.pointerLeave()
    handle.pointerEnter()
    vi.advanceTimersByTime(500)
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    document.body.dispatchEvent(escape)
    expect(a.open).toBe(false)
    expect(escape.defaultPrevented).toBe(true)
    const next = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    document.body.dispatchEvent(next)
    expect(next.defaultPrevented).toBe(false)
  })

  test('pressing inside the open surface does not close it', () => {
    const controller = createFloatingController()
    const a = surface('a', opened)
    const handle = controller.register(a.surface)
    handle.pointerEnter()
    vi.advanceTimersByTime(500)
    fireEvent.pointerDown(a.floating)
    expect(a.open).toBe(true)
  })

  test('keyboard focus opens at once; focus that follows a click does not', () => {
    const controller = createFloatingController()
    const a = surface('a', opened)
    const handle = controller.register(a.surface)
    handle.focus()
    expect(a.open).toBe(true)
    handle.blur()
    expect(a.open).toBe(false)
    fireEvent.pointerDown(document.body)
    handle.focus()
    expect(a.open).toBe(false)
    handle.blur()
    fireEvent.keyDown(document.body, { key: 'Tab' })
    handle.focus()
    expect(a.open).toBe(true)
  })

  test('a tooltip inside an open hover card keeps the card open', () => {
    const controller = createFloatingController()
    const card = surface('card', opened)
    const inner = surface('inner', opened)
    card.floating.appendChild(inner.anchor)
    const cardHandle = controller.register(card.surface)
    const innerHandle = controller.register(inner.surface)
    cardHandle.pointerEnter()
    vi.advanceTimersByTime(500)
    cardHandle.pointerEnter()
    innerHandle.pointerEnter()
    // Inside a card the tooltip still waits for the delay.
    expect(inner.open).toBe(false)
    vi.advanceTimersByTime(500)
    expect(card.open).toBe(true)
    expect(inner.open).toBe(true)
    // The pointer moves onto the tooltip, outside the card's own element.
    cardHandle.pointerLeave()
    vi.advanceTimersByTime(1000)
    expect(card.open).toBe(true)
    innerHandle.pointerLeave()
    vi.advanceTimersByTime(100)
    expect(inner.open).toBe(false)
    vi.advanceTimersByTime(100)
    expect(card.open).toBe(false)
  })

  test('disposing clears pending timers', () => {
    const controller = createFloatingController()
    const a = surface('a', opened)
    const handle = controller.register(a.surface)
    handle.pointerEnter()
    handle.dispose()
    vi.advanceTimersByTime(1000)
    expect(opened).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

// The position is measured in a microtask, so a just-opened tooltip is still hidden in these synchronous tests.
const tip = () => screen.queryByRole('tooltip', { hidden: true })

describe('Tooltip', () => {
  afterEach(() => vi.useRealTimers())

  test('hovering neighbours never shows two tooltips', () => {
    vi.useFakeTimers()
    render(() => (
      <>
        <Tooltip content="First">{trigger => <button {...trigger}>One</button>}</Tooltip>
        <Tooltip content="Second">{trigger => <button {...trigger}>Two</button>}</Tooltip>
      </>
    ))
    const one = screen.getByRole('button', { name: 'One' }).parentElement!
    const two = screen.getByRole('button', { name: 'Two' }).parentElement!
    fireEvent.pointerEnter(one)
    vi.advanceTimersByTime(200)
    flush()
    expect(tip()).toBeNull()
    vi.advanceTimersByTime(300)
    flush()
    expect(tip()!.textContent).toBe('First')
    fireEvent.pointerLeave(one)
    fireEvent.pointerEnter(two)
    flush()
    expect(screen.queryAllByRole('tooltip', { hidden: true })).toHaveLength(1)
    expect(tip()!.textContent).toBe('Second')
    expect(tip()!.hasAttribute('data-instant')).toBe(true)
    fireEvent.pointerLeave(two)
    vi.advanceTimersByTime(100)
    flush()
    expect(tip()).toBeNull()
  })

  test('ignores touch hovers', () => {
    vi.useFakeTimers()
    render(() => <Tooltip content="Name">{trigger => <button {...trigger}>Avatar</button>}</Tooltip>)
    fireEvent.pointerEnter(screen.getByRole('button').parentElement!, { pointerType: 'touch' })
    vi.advanceTimersByTime(1000)
    flush()
    expect(tip()).toBeNull()
  })

  test('icon buttons are named without a tooltip unless one is given', () => {
    vi.useFakeTimers()
    render(() => (
      <>
        <IconButton label="Close">
          <span>x</span>
        </IconButton>
        <IconButton label="Balance teams" tooltip="Balance teams">
          <span>scales</span>
        </IconButton>
      </>
    ))
    const close = screen.getByRole('button', { name: 'Close' })
    expect(close.hasAttribute('title')).toBe(false)
    fireEvent.pointerEnter(close.parentElement!)
    fireEvent.focusIn(close)
    vi.advanceTimersByTime(1000)
    flush()
    expect(tip()).toBeNull()
    fireEvent.focusOut(close)
    fireEvent.pointerLeave(close.parentElement!)
    fireEvent.pointerEnter(screen.getByRole('button', { name: 'Balance teams' }).parentElement!)
    vi.advanceTimersByTime(500)
    flush()
    expect(tip()!.textContent).toBe('Balance teams')
  })
})

test('Tab goes from a trigger through the links in its card and back, and Escape returns to the trigger', () => {
  const card = () => screen.queryByRole('dialog', { hidden: true })
  const links = () => (
    <>
      <a href="/one">One</a>
      <a href="/two">Two</a>
    </>
  )
  render(() => (
    <HoverPopover press label="Card" content={links}>
      <button aria-haspopup="dialog">Seat</button>
    </HoverPopover>
  ))
  const seat = screen.getByRole('button', { name: 'Seat' })
  const press = (key: string, shiftKey = false) => {
    const moved = !fireEvent.keyDown(document.activeElement!, { key, shiftKey })
    flush()
    return [moved, document.activeElement!.textContent]
  }
  press('Tab')
  seat.focus()
  flush()
  expect(card()).not.toBeNull()
  expect(press('Tab')).toEqual([true, 'One'])
  expect(press('Tab')).toEqual([true, 'Two'])
  expect(press('Tab', true)).toEqual([true, 'One'])
  expect(press('Tab', true)).toEqual([true, 'Seat'])
  press('Tab')
  press('Tab')
  // After the last link the browser itself moves on, starting from the trigger.
  expect(press('Tab')).toEqual([false, 'Seat'])
  press('Tab')
  expect(press('Escape')[1]).toBe('Seat')
  expect(card()).toBeNull()
})
