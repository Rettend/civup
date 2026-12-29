import type { FloatingSide } from './floating-position'
import type { JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'
import { createEffect, createSignal, createUniqueId, For, Show } from 'solid-js'
import { bodyZoom, floatingPosition } from './floating-position'
import { IconButton } from './IconButton'
import './controls.css'

export interface MenuItem {
  label: string
  /** Phosphor icon class shown before the label. */
  icon?: string
  onSelect: () => void
  tone?: 'danger'
  disabled?: boolean
}

export interface MenuTriggerProps {
  'aria-haspopup': 'menu' | 'dialog'
  'aria-expanded': 'true' | 'false'
  'aria-controls': string | undefined
  'onClick': () => void
}

/**
 * Icon button that opens a menu of actions, or a small popover when `content` is given
 * (for example a sign-in prompt). Closes on Escape, outside clicks and after a choice.
 * Pass `trigger` to open it from a labelled button instead of the icon button.
 */
export function Menu(props: {
  label: string
  icon?: JSX.Element
  items?: readonly MenuItem[]
  content?: (close: () => void) => JSX.Element
  trigger?: (props: MenuTriggerProps) => JSX.Element
  side?: FloatingSide
}) {
  const id = createUniqueId()
  const [open, setOpen] = createSignal(false)
  const [position, setPosition] = createSignal<ReturnType<typeof floatingPosition> | null>(null)
  let anchor: HTMLSpanElement | undefined
  let popup: HTMLDivElement | undefined
  const items = () => [...(popup?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled)') ?? [])]
  const close = (refocus = true) => {
    setOpen(false)
    if (refocus) anchor?.querySelector('button')?.focus()
  }
  createEffect(open, visible => {
    if (!visible) {
      setPosition(null)
      return
    }
    const measure = () => {
      if (!anchor || !popup) return
      const rect = anchor.getBoundingClientRect()
      const next = floatingPosition(
        rect,
        popup.getBoundingClientRect(),
        { width: window.innerWidth, height: window.innerHeight },
        props.side ?? 'bottom',
        bodyZoom(),
      )
      // Align the menu's right edge with the trigger instead of centring it.
      const scale = bodyZoom()
      const width = popup.getBoundingClientRect().width
      setPosition({ ...next, left: Math.max(8, rect.right - width) / scale })
    }
    const outside = (event: PointerEvent) => {
      const target = event.target as Node
      if (!anchor?.contains(target) && !popup?.contains(target)) close(false)
    }
    queueMicrotask(() => {
      measure()
      ;(items()[0] ?? popup?.querySelector<HTMLElement>('a, button, input, textarea'))?.focus()
    })
    window.addEventListener('resize', measure)
    window.addEventListener('scroll', measure, true)
    document.addEventListener('pointerdown', outside, true)
    return () => {
      window.removeEventListener('resize', measure)
      window.removeEventListener('scroll', measure, true)
      document.removeEventListener('pointerdown', outside, true)
    }
  })
  const trigger: MenuTriggerProps = {
    get 'aria-haspopup'() {
      return props.items ? 'menu' : 'dialog'
    },
    get 'aria-expanded'() {
      return open() ? 'true' : 'false'
    },
    get 'aria-controls'() {
      return open() ? id : undefined
    },
    'onClick': () => setOpen(value => !value),
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      close()
      return
    }
    if (event.key === 'Tab') {
      close(false)
      return
    }
    if (!props.items || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const list = items()
    const index = list.indexOf(document.activeElement as HTMLElement)
    const next =
      event.key === 'Home'
        ? 0
        : event.key === 'End'
          ? list.length - 1
          : (index + (event.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length
    list[next]?.focus()
  }
  return (
    <span ref={anchor} class="civup-menu-anchor">
      <Show
        when={props.trigger}
        fallback={
          <IconButton label={props.label} {...trigger}>
            {props.icon ?? <span class="i-ph:dots-three-bold" aria-hidden="true" />}
          </IconButton>
        }
      >
        {render => render()(trigger)}
      </Show>
      <Show when={open()}>
        <Portal>
          <div
            ref={popup}
            id={id}
            class="civup-menu"
            role={props.items ? 'menu' : 'dialog'}
            aria-label={props.label}
            style={{
              left: `${position()?.left ?? 0}px`,
              top: `${position()?.top ?? 0}px`,
              visibility: position() ? 'visible' : 'hidden',
            }}
            onKeyDown={onKeyDown}
          >
            <Show when={props.items} fallback={props.content?.(close)}>
              <For each={props.items}>
                {item => (
                  <button
                    type="button"
                    role="menuitem"
                    class="civup-menu-item"
                    data-tone={item.tone}
                    disabled={item.disabled}
                    onClick={() => {
                      close()
                      item.onSelect()
                    }}
                  >
                    <Show when={item.icon}>{icon => <span class={icon()} aria-hidden="true" />}</Show>
                    {item.label}
                  </button>
                )}
              </For>
            </Show>
          </div>
        </Portal>
      </Show>
    </span>
  )
}
