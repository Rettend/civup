import type { FloatingSide } from '../ui/floating-position'
import type { JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'
import { createEffect, createSignal, createUniqueId, onCleanup, Show } from 'solid-js'
import { floatingController } from '../ui/floating-controller'
import { bodyZoom, floatingPosition } from '../ui/floating-position'
import './stats.css'

/** Marks hover triggers so a hover card can tell when the pointer is on a nested trigger with its own surface. */
const NESTED_TRIGGER = '.civup-tooltip-target, .cu-hover-anchor'
/** How long the pointer rests on another `beside` anchor before its card replaces the open one. */
const BESIDE_REST = 200

/**
 * Extra detail that opens on hover or focus and stays open while the pointer is on it. It shares timing with
 * tooltips, so only one is open at a time; Escape closes it. Over a nested trigger (such as a tooltip or a player link
 * with its own hover card, or anything matching `ignore`) this card closes and lets that one open instead.
 * `onIntent` runs once the pointer or focus has stayed, so the content can load. While `enabled` is false the card
 * stays closed, and it opens as soon as it turns true if the pointer or focus is still there. `press` also opens it
 * with a click, tap or Enter on the anchor.
 */
export function HoverPopover(props: {
  content: () => JSX.Element
  children: JSX.Element
  class?: string
  anchorClass?: string
  side?: FloatingSide
  ignore?: string
  enabled?: boolean
  onIntent?: () => void
  /** Names the card and makes it a dialog, for cards with more than a short description. */
  label?: string
  press?: boolean
  /**
   * Lines the card up with the anchor's edge and never covers the anchor, even in a small window. The pointer can
   * cross other `beside` anchors on its way to the card.
   */
  beside?: boolean
  /** Closes the card when this changes, such as when someone else takes the seat. */
  resetKey?: unknown
  onOpenChange?: (open: boolean) => void
}) {
  const id = createUniqueId()
  const [wanted, setWanted] = createSignal(false)
  const [instant, setInstant] = createSignal(false)
  const open = () => wanted() && (props.enabled ?? true)
  const [position, setPosition] = createSignal<ReturnType<typeof floatingPosition> | null>(null)
  let anchor: HTMLSpanElement | undefined
  let card: HTMLDivElement | undefined
  const handle = floatingController.register(
    {
      setOpen(value, skipFade) {
        if (value) {
          props.onIntent?.()
        } else {
          if (props.press && card?.contains(document.activeElement)) focusTrigger()
          card = undefined
        }
        setInstant(skipFade)
        setWanted(value)
      },
      anchor: () => anchor,
      floating: () => card,
    },
    { closeDelay: 150, rest: () => (props.beside ? BESIDE_REST : 0) },
  )
  onCleanup(() => handle.dispose())
  createEffect(
    () => props.resetKey,
    () => handle.close(),
  )
  createEffect(open, visible => {
    props.onOpenChange?.(visible)
  })
  const trigger = () => anchor?.querySelector<HTMLElement>('[aria-haspopup]')
  let returning = false
  const focusTrigger = () => {
    returning = true
    trigger()?.focus({ preventScroll: true })
    returning = false
  }
  // The card is rendered at the end of the page, so Tab goes from the anchor through its links and back.
  const tab = (event: KeyboardEvent) => {
    if (!props.press || event.key !== 'Tab' || !card) return
    const stops = [trigger(), ...card.querySelectorAll<HTMLElement>('a[href]')]
    const at = stops.indexOf(document.activeElement as HTMLElement)
    if (at < 0) return
    const next = stops[at + (event.shiftKey ? -1 : 1)]
    if (next) {
      event.preventDefault()
      next.focus()
    } else if (at > 0) {
      focusTrigger()
    }
  }
  const nested = (target: EventTarget | null) => {
    if (!(target instanceof Element)) return false
    if (props.ignore && target.closest(props.ignore)) return true
    const trigger = target.closest(NESTED_TRIGGER)
    return !!trigger && trigger !== anchor && !!anchor?.contains(trigger)
  }
  const over = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return
    if (nested(event.target)) handle.pointerLeave()
    else handle.pointerEnter()
  }
  createEffect(open, visible => {
    if (!visible) {
      setPosition(null)
      return
    }
    const measure = () => {
      if (!anchor || !card) return
      const zoom = bodyZoom()
      let { width, height } = card.getBoundingClientRect()
      // A shortened card scrolls, so measure all of its content to know whether it fits again.
      if (props.beside) height = Math.max(height, (card.scrollHeight + card.offsetHeight - card.clientHeight) * zoom)
      setPosition(
        floatingPosition(
          anchor.getBoundingClientRect(),
          { width, height },
          { width: window.innerWidth, height: window.innerHeight },
          props.side ?? 'bottom',
          zoom,
          props.beside ? { align: 'start', keepClear: true } : undefined,
        ),
      )
    }
    queueMicrotask(measure)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    if (card) observer?.observe(card)
    window.addEventListener('resize', measure)
    return () => {
      observer?.disconnect()
      window.removeEventListener('resize', measure)
    }
  })
  return (
    <span
      ref={anchor}
      class={['cu-hover-anchor', props.anchorClass]}
      aria-describedby={open() && !props.label ? id : undefined}
      onPointerOver={over}
      onPointerMove={event => props.beside && over(event)}
      onKeyDown={tab}
      onPointerLeave={() => handle.pointerLeave()}
      onFocusIn={event => {
        if (!returning && !nested(event.target)) handle.focus()
      }}
      onFocusOut={event => {
        const to = event.relatedTarget as Node | null
        if (!anchor?.contains(to) && !(props.press && card?.contains(to))) handle.blur()
      }}
      onClick={event => {
        if (props.press && !card?.contains(event.target) && !nested(event.target)) handle.press()
      }}
    >
      {props.children}
      <Show when={open()}>
        <Portal>
          <div
            ref={card}
            id={id}
            role={props.label ? 'dialog' : 'tooltip'}
            aria-label={props.label}
            class={['cu-hover-card', props.class]}
            data-instant={instant() ? '' : undefined}
            style={{
              'left': `${position()?.left ?? 0}px`,
              'top': `${position()?.top ?? 0}px`,
              'max-height': position()?.maxHeight == null ? undefined : `${position()!.maxHeight}px`,
              'visibility': position() ? 'visible' : 'hidden',
            }}
            onPointerEnter={event => !(props.press && event.pointerType === 'touch') && handle.pointerEnter()}
            onPointerLeave={event => !(props.press && event.pointerType === 'touch') && handle.pointerLeave()}
            // Pressing the card must not take focus from the anchor, which would close it.
            onMouseDown={event => props.press && event.preventDefault()}
          >
            {props.content()}
          </div>
        </Portal>
      </Show>
    </span>
  )
}
