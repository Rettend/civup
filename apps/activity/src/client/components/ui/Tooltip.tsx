import type { FloatingSide } from './floating-position'
import type { JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'
import { createEffect, createSignal, createUniqueId, onCleanup, Show } from 'solid-js'
import { floatingController } from './floating-controller'
import { bodyZoom, floatingPosition } from './floating-position'
import './controls.css'

export interface TooltipProps {
  content: JSX.Element
  side?: FloatingSide
  disabled?: boolean
  class?: string
  describedBy?: string
  children: (trigger: { 'aria-describedby': string | undefined }) => JSX.Element
}

/**
 * A short label or fact for a trigger. Only one tooltip is open at a time; timing and dismissal come from the shared
 * floating controller. Use it for information that is not otherwise visible, not to repeat a button's label.
 */
export function Tooltip(props: TooltipProps) {
  const id = createUniqueId()
  const [open, setOpen] = createSignal(false)
  const [instant, setInstant] = createSignal(false)
  const [position, setPosition] = createSignal<ReturnType<typeof floatingPosition> | null>(null)
  let anchor: HTMLSpanElement | undefined
  let tip: HTMLSpanElement | undefined
  const handle = floatingController.register({
    setOpen(value, skipFade) {
      if (!value) tip = undefined
      setInstant(skipFade)
      setOpen(value)
    },
    anchor: () => anchor,
    floating: () => tip,
  })
  onCleanup(() => handle.dispose())
  const visible = () => open() && !props.disabled
  createEffect(
    () => !!props.disabled,
    disabled => {
      if (disabled) handle.close()
    },
  )
  const trigger = {
    get 'aria-describedby'() {
      return [props.describedBy, visible() ? id : undefined].filter(Boolean).join(' ') || undefined
    },
  }
  const enter = (event: PointerEvent) => {
    if (event.pointerType === 'touch' || props.disabled) return
    handle.pointerEnter()
  }
  createEffect(visible, shown => {
    if (!shown) {
      setPosition(null)
      return
    }
    let disposed = false
    const measure = () => {
      if (disposed || !anchor || !tip) return
      setPosition(
        floatingPosition(
          anchor.getBoundingClientRect(),
          tip.getBoundingClientRect(),
          { width: window.innerWidth, height: window.innerHeight },
          props.side ?? 'top',
          bodyZoom(),
        ),
      )
    }
    queueMicrotask(measure)
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
    const zoomObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(measure)
    zoomObserver?.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] })
    if (anchor) observer?.observe(anchor)
    if (tip) observer?.observe(tip)
    window.addEventListener('resize', measure)
    return () => {
      disposed = true
      observer?.disconnect()
      zoomObserver?.disconnect()
      window.removeEventListener('resize', measure)
    }
  })
  return (
    <span
      ref={anchor}
      class={['civup-tooltip-target', props.class]}
      onPointerEnter={enter}
      onPointerLeave={() => handle.pointerLeave()}
      onFocusIn={() => {
        if (!props.disabled) handle.focus()
      }}
      onFocusOut={event => {
        if (!anchor?.contains(event.relatedTarget as Node | null)) handle.blur()
      }}
    >
      {props.children(trigger)}
      <Show when={visible()}>
        <Portal>
          <span
            ref={tip}
            id={id}
            role="tooltip"
            class="civup-tooltip"
            data-side={position()?.side}
            data-instant={instant() ? '' : undefined}
            style={{
              left: `${position()?.left ?? 0}px`,
              top: `${position()?.top ?? 0}px`,
              visibility: position() ? 'visible' : 'hidden',
            }}
            onPointerEnter={() => handle.pointerEnter()}
            onPointerLeave={() => handle.pointerLeave()}
          >
            <span class="civup-tooltip-content">{props.content}</span>
          </span>
        </Portal>
      </Show>
    </span>
  )
}
