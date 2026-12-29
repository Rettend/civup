import type { JSX } from '@solidjs/web'
import { Portal } from '@solidjs/web'
import { createEffect, createSignal, createUniqueId, For, onFlush, Show } from 'solid-js'
import { bodyZoom } from './floating-position'
import './controls.css'

export interface DropdownOption {
  value: string
  label: string
  disabled?: boolean
  render?: () => JSX.Element
}

export interface DropdownProps {
  label?: string
  ariaLabel?: string
  value?: string
  placeholder?: string
  options: DropdownOption[]
  disabled?: boolean
  tone?: 'accent' | 'neutral'
  onChange?: (value: string) => void
  class?: string
}

export function Dropdown(props: DropdownProps) {
  const id = createUniqueId()
  const [open, setOpen] = createSignal(false)
  const [active, setActive] = createSignal(-1)
  const [position, setPosition] = createSignal({ left: 0, top: 0, width: 0, maxHeight: 280 })
  let trigger: HTMLButtonElement | undefined
  let popup: HTMLDivElement | undefined
  let search = ''
  let searchedAt = 0
  const selected = () => props.options.find(option => option.value === props.value)
  const optionId = (index: number) => `${id}-option-${index}`
  const enabled = (start: number, step: number) => {
    for (let index = start; index >= 0 && index < props.options.length; index += step)
      if (!props.options[index]?.disabled) return index
    return -1
  }
  const show = (last = false) => {
    if (props.disabled) return
    const index = props.options.findIndex(option => option.value === props.value && !option.disabled)
    setActive(index >= 0 ? index : enabled(last ? props.options.length - 1 : 0, last ? -1 : 1))
    setOpen(true)
  }
  const choose = (index: number) => {
    const option = props.options[index]
    if (props.disabled || !option || option.disabled) return
    // onChange may start a save; close on its own so the menu doesn't stay open until the save finishes.
    onFlush(() => setOpen(false))
    trigger?.focus()
    props.onChange?.(option.value)
  }
  const keyDown: JSX.EventHandlerUnion<HTMLButtonElement, KeyboardEvent> = event => {
    if (props.disabled) return
    if (event.key === 'Escape' && open()) {
      event.preventDefault()
      event.stopPropagation()
      setOpen(false)
      return
    }
    if (event.key === 'Tab') {
      setOpen(false)
      return
    }
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault()
      if (open()) choose(active())
      else show()
      return
    }
    if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      if (!open()) {
        show(event.key === 'ArrowUp' || event.key === 'End')
        return
      }
      const next =
        event.key === 'Home'
          ? enabled(0, 1)
          : event.key === 'End'
            ? enabled(props.options.length - 1, -1)
            : enabled(active() + (event.key === 'ArrowDown' ? 1 : -1), event.key === 'ArrowDown' ? 1 : -1)
      if (next >= 0) setActive(next)
      return
    }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault()
      const now = Date.now()
      search = now - searchedAt < 700 ? search + event.key : event.key
      searchedAt = now
      const query = search.toLocaleLowerCase()
      const start = open() ? active() + 1 : 0
      for (let offset = 0; offset < props.options.length; offset++) {
        const index = (start + offset) % props.options.length
        const option = props.options[index]
        if (option && !option.disabled && option.label.toLocaleLowerCase().startsWith(query)) {
          setOpen(true)
          setActive(index)
          break
        }
      }
    }
  }
  createEffect(
    () => ({ open: open(), disabled: props.disabled }),
    state => {
      if (state.disabled) {
        setOpen(false)
        return
      }
      if (!state.open) return
      let disposed = false
      const measure = () => {
        if (disposed || !trigger) return
        const rect = trigger.getBoundingClientRect()
        const scale = bodyZoom()
        const edge = 8 * scale
        const gap = 5 * scale
        const below = window.innerHeight - rect.bottom - gap - edge
        const above = rect.top - gap - edge
        const measuredHeight = popup?.getBoundingClientRect().height || 280 * scale
        const up = below < Math.min(280 * scale, measuredHeight) && above > below
        const height = Math.min(280 * scale, up ? above : below)
        const actualHeight = Math.min(measuredHeight, height)
        setPosition({
          left: Math.max(edge, Math.min(rect.left, window.innerWidth - rect.width - edge)) / scale,
          top: (up ? Math.max(edge, rect.top - gap - actualHeight) : rect.bottom + gap) / scale,
          width: Math.min(rect.width, window.innerWidth - edge * 2) / scale,
          maxHeight: Math.max(32, height / scale),
        })
      }
      const outside = (event: PointerEvent) => {
        if (!trigger?.contains(event.target as Node) && !popup?.contains(event.target as Node)) setOpen(false)
      }
      queueMicrotask(measure)
      const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(measure)
      const zoomObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(measure)
      zoomObserver?.observe(document.body, { attributes: true, attributeFilter: ['style', 'class'] })
      if (trigger) observer?.observe(trigger)
      if (popup) observer?.observe(popup)
      document.addEventListener('pointerdown', outside)
      window.addEventListener('resize', measure)
      window.addEventListener('scroll', measure, true)
      return () => {
        disposed = true
        observer?.disconnect()
        zoomObserver?.disconnect()
        document.removeEventListener('pointerdown', outside)
        window.removeEventListener('resize', measure)
        window.removeEventListener('scroll', measure, true)
      }
    },
  )
  // Effects treat a returned function as cleanup, so this must not return the promise that scrollIntoView now returns.
  createEffect(active, index => {
    popup?.querySelector<HTMLElement>(`[data-index="${index}"]`)?.scrollIntoView?.({ block: 'nearest' })
  })
  return (
    <div class={['civup-field', props.class]}>
      <Show when={props.label}>
        <label class="civup-field-label" for={`${id}-trigger`}>
          {props.label}
        </label>
      </Show>
      <button
        ref={trigger}
        id={`${id}-trigger`}
        type="button"
        role="combobox"
        aria-label={props.ariaLabel ?? props.label}
        aria-expanded={open() ? 'true' : 'false'}
        aria-haspopup="listbox"
        aria-controls={`${id}-list`}
        aria-activedescendant={open() && active() >= 0 ? optionId(active()) : undefined}
        disabled={props.disabled}
        class="civup-select-trigger"
        onKeyDown={keyDown}
        onBlur={() => setOpen(false)}
        onClick={() => {
          if (open()) setOpen(false)
          else show()
        }}
      >
        <span class="min-w-0 truncate">
          {selected()?.render?.() ?? selected()?.label ?? props.value ?? props.placeholder ?? ''}
        </span>
        <span class="i-ph-caret-down text-xs text-fg-subtle" aria-hidden="true" />
      </button>
      <Show when={open()}>
        <Portal>
          <div
            ref={popup}
            id={`${id}-list`}
            role="listbox"
            aria-label={props.ariaLabel ?? props.label}
            class="civup-select-popup"
            data-tone={props.tone ?? 'accent'}
            style={{
              'left': `${position().left}px`,
              'top': `${position().top}px`,
              'width': `${position().width}px`,
              'max-height': `${position().maxHeight}px`,
              'visibility': position().width ? 'visible' : 'hidden',
            }}
            onPointerDown={event => event.preventDefault()}
          >
            <For each={props.options}>
              {(option, index) => (
                <div
                  id={optionId(index())}
                  role="option"
                  aria-selected={option.value === props.value ? 'true' : 'false'}
                  aria-disabled={option.disabled ? 'true' : undefined}
                  data-active={active() === index() ? 'true' : undefined}
                  data-index={index()}
                  class="civup-select-option"
                  onPointerMove={() => {
                    if (!option.disabled) setActive(index())
                  }}
                  onClick={() => choose(index())}
                >
                  <span>{option.render?.() ?? option.label}</span>
                  <Show when={option.value === props.value}>
                    <span class="i-ph-check" aria-hidden="true" />
                  </Show>
                </div>
              )}
            </For>
          </div>
        </Portal>
      </Show>
    </div>
  )
}
