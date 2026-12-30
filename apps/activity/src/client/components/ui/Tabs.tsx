import type { Accessor } from 'solid-js'
import { createMemo, For } from 'solid-js'
import './controls.css'

type MaybeAccessor<T> = T | Accessor<T>

interface TabOption<T extends string = string> {
  value: T
  label: string
  ariaLabel?: string
  disabled?: boolean
}

export interface TabsProps<T extends string = string> {
  ariaLabel?: string
  options: TabOption<T>[]
  value?: MaybeAccessor<T>
  disabled?: MaybeAccessor<boolean>
  onChange?: (value: T) => void
  class?: string
}

export function Tabs<T extends string = string>(local: TabsProps<T>) {
  const resolve = <V,>(v: MaybeAccessor<V> | undefined) => (typeof v === 'function' ? (v as Accessor<V>)() : v)
  const value = createMemo(() => resolve(local.value))
  const disabled = createMemo(() => resolve(local.disabled) ?? false)

  return (
    <div class={['civup-segments', local.class]} role="group" aria-label={local.ariaLabel}>
      <For each={local.options}>
        {option => {
          const active = () => value() === option.value
          return (
            <button
              type="button"
              class="civup-segment"
              data-label={option.label}
              disabled={disabled() || option.disabled}
              aria-pressed={active() ? 'true' : 'false'}
              aria-label={option.ariaLabel ?? option.label}
              onClick={() => local.onChange?.(option.value)}
              onKeyDown={event => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                const buttons = Array.from(
                  event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'),
                )
                const index = buttons.indexOf(event.currentTarget)
                const next =
                  event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? buttons.length - 1
                      : (index + (event.key === 'ArrowRight' ? 1 : -1) + buttons.length) % buttons.length
                buttons[next]?.focus()
                buttons[next]?.click()
              }}
            >
              <span>{option.label}</span>
            </button>
          )
        }}
      </For>
    </div>
  )
}
