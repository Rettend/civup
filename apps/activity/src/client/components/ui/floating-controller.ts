/**
 * Shared hover timing for tooltips and hover cards, so only one is visible at a time.
 *
 * The first surface opens after a hover delay. While one is open, or just after it closed, moving to a neighbouring
 * trigger opens the next one at once. Leaving a trigger closes its surface after a short grace period, so the pointer
 * can move onto it. Keyboard focus opens it at once. Escape, a pointer press, scrolling and leaving the window close it.
 * A surface whose trigger sits inside another open surface (a tooltip inside a hover card) keeps that parent open.
 * Surfaces with `rest` let the pointer cross each other's triggers: one replaces another only once the pointer has
 * stopped on its trigger for that long, and the open one stays until then.
 */

export const OPEN_DELAY = 500
export const CLOSE_DELAY = 100
export const WARM_WINDOW = 300
const POINTER_FOCUS_WINDOW = 1000

export interface FloatingSurface {
  /** Shows or hides the surface. `instant` is true when it replaces a neighbour and should skip its fade. */
  setOpen: (open: boolean, instant: boolean) => void
  /** The trigger element. */
  anchor: () => Element | undefined
  /** The rendered floating element while open. */
  floating: () => Element | undefined
}

export interface FloatingHandle {
  /** The pointer entered the trigger or the open surface, or moved on a trigger with `rest`. */
  pointerEnter: () => void
  /** The pointer left the trigger or the open surface. */
  pointerLeave: () => void
  /** The trigger received focus. Only keyboard focus opens the surface. */
  focus: () => void
  /** Focus left the trigger. */
  blur: () => void
  /** A click, tap or Enter on the trigger. Opens the surface, unless this same press just closed it. */
  press: () => void
  /** Closes the surface now, for example when its trigger becomes disabled. */
  close: () => void
  isOpen: () => boolean
  dispose: () => void
}

interface Entry {
  surface: FloatingSurface
  openDelay: number
  closeDelay: number
  rest: () => number
  pointer: boolean
  focus: boolean
  suppressed: boolean
  timer?: ReturnType<typeof setTimeout>
}

export interface FloatingControllerOptions {
  openDelay?: number
  closeDelay?: number
  warmWindow?: number
  now?: () => number
}

export function createFloatingController(options: FloatingControllerOptions = {}) {
  const warmWindow = options.warmWindow ?? WARM_WINDOW
  const now = options.now ?? (() => Date.now())
  const entries = new Set<Entry>()
  const open = new Set<Entry>()
  let lastClosedAt = Number.NEGATIVE_INFINITY
  // Focus that follows a pointer press (a click, or a dialog moving focus after one) does not open tooltips.
  let pointerPressedAt = Number.NEGATIVE_INFINITY
  let openAtPress = new Set<Entry>()
  let unbind: (() => void) | undefined

  const active = (entry: Entry) => entry.pointer || entry.focus
  const clearTimer = (entry: Entry) => {
    clearTimeout(entry.timer)
    entry.timer = undefined
  }
  /** True when `child`'s trigger sits inside `parent`'s open surface. */
  const hosts = (parent: Entry, child: Entry) => {
    if (parent === child) return false
    const anchor = child.surface.anchor()
    return !!anchor && !!parent.surface.floating()?.contains(anchor)
  }
  const warm = (entry: Entry) =>
    [...open].some(other => other !== entry && !hosts(other, entry)) || now() - lastClosedAt <= warmWindow

  const show = (entry: Entry, instant: boolean) => {
    clearTimer(entry)
    if (open.has(entry)) return
    for (const other of Array.from(open)) if (!hosts(other, entry)) closeNow(other)
    open.add(entry)
    entry.surface.setOpen(true, instant)
  }

  const closeNow = (entry: Entry) => {
    clearTimer(entry)
    if (!open.has(entry)) return
    const children = [...open].filter(other => hosts(entry, other))
    const parents = [...open].filter(other => hosts(other, entry))
    for (const child of children) closeNow(child)
    open.delete(entry)
    entry.surface.setOpen(false, false)
    lastClosedAt = now()
    for (const parent of parents) if (!active(parent)) scheduleClose(parent)
  }

  const scheduleClose = (entry: Entry) => {
    clearTimer(entry)
    if (!open.has(entry)) return
    // A tooltip inside a hover card keeps the card open while it is in use.
    if ([...open].some(other => hosts(entry, other) && active(other))) return
    entry.timer = setTimeout(() => closeNow(entry), entry.closeDelay)
  }

  /** Other open surfaces that wait for the pointer to rest on `entry` before giving way to it. */
  const waiting = (entry: Entry) =>
    entry.rest() ? [...open].filter(other => other !== entry && other.rest() && !hosts(other, entry)) : []
  const stopWaiting = (entry: Entry) => {
    for (const other of waiting(entry)) if (!active(other)) scheduleClose(other)
  }

  const closeAll = (suppressActive: boolean) => {
    for (const entry of entries) {
      if (suppressActive && active(entry)) entry.suppressed = true
      clearTimer(entry)
    }
    for (const entry of Array.from(open)) closeNow(entry)
    lastClosedAt = Number.NEGATIVE_INFINITY
  }

  const insideOpenSurface = (target: EventTarget | null) =>
    target instanceof Node && [...open].some(entry => entry.surface.floating()?.contains(target))

  const bind = () => {
    if (unbind || typeof document === 'undefined') return
    const pointerDown = (event: PointerEvent) => {
      pointerPressedAt = now()
      openAtPress = new Set(open)
      if (insideOpenSurface(event.target)) return
      closeAll(true)
    }
    const keyDown = (event: KeyboardEvent) => {
      openAtPress.clear()
      if (event.key === 'Escape') {
        if (!open.size) return
        event.preventDefault()
        event.stopPropagation()
        closeAll(true)
        return
      }
      pointerPressedAt = Number.NEGATIVE_INFINITY
    }
    const scroll = (event: Event) => {
      if (!open.size && ![...entries].some(entry => entry.timer)) return
      if (insideOpenSurface(event.target)) return
      closeAll(false)
    }
    const blur = () => closeAll(false)
    document.addEventListener('pointerdown', pointerDown, true)
    document.addEventListener('keydown', keyDown, true)
    window.addEventListener('scroll', scroll, true)
    window.addEventListener('blur', blur)
    unbind = () => {
      document.removeEventListener('pointerdown', pointerDown, true)
      document.removeEventListener('keydown', keyDown, true)
      window.removeEventListener('scroll', scroll, true)
      window.removeEventListener('blur', blur)
      unbind = undefined
    }
  }

  function register(
    surface: FloatingSurface,
    timing: { openDelay?: number; closeDelay?: number; rest?: () => number } = {},
  ): FloatingHandle {
    const entry: Entry = {
      surface,
      openDelay: timing.openDelay ?? options.openDelay ?? OPEN_DELAY,
      closeDelay: timing.closeDelay ?? options.closeDelay ?? CLOSE_DELAY,
      rest: timing.rest ?? (() => 0),
      pointer: false,
      focus: false,
      suppressed: false,
    }
    entries.add(entry)
    bind()
    const release = () => {
      if (active(entry)) return
      entry.suppressed = false
      if (open.has(entry)) scheduleClose(entry)
      else clearTimer(entry)
      stopWaiting(entry)
    }
    return {
      pointerEnter() {
        entry.pointer = true
        if (entry.suppressed) return
        if (open.has(entry)) {
          clearTimer(entry)
          return
        }
        const rest = entry.rest()
        if (rest && warm(entry)) {
          for (const other of waiting(entry)) clearTimer(other)
          clearTimer(entry)
          entry.timer = setTimeout(() => show(entry, true), rest)
          return
        }
        if (entry.timer) return
        if (warm(entry)) show(entry, true)
        else entry.timer = setTimeout(() => show(entry, false), entry.openDelay)
      },
      pointerLeave() {
        entry.pointer = false
        release()
      },
      focus() {
        if (now() - pointerPressedAt < POINTER_FOCUS_WINDOW) return
        entry.focus = true
        if (!entry.suppressed) show(entry, false)
      },
      blur() {
        entry.focus = false
        release()
        if (!active(entry)) closeNow(entry)
      },
      press() {
        if (openAtPress.delete(entry)) return
        entry.suppressed = false
        show(entry, false)
      },
      close() {
        closeNow(entry)
      },
      isOpen: () => open.has(entry),
      dispose() {
        clearTimer(entry)
        stopWaiting(entry)
        open.delete(entry)
        entries.delete(entry)
        openAtPress.delete(entry)
        if (!entries.size) unbind?.()
      },
    }
  }

  return { register, closeAll: () => closeAll(false) }
}

/** The app-wide controller. Every tooltip and hover card shares it. */
export const floatingController = createFloatingController()
