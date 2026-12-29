import type { JSX } from '@solidjs/web'
import type { Accessor } from 'solid-js'
import { createUniqueId, omit } from 'solid-js'
import './controls.css'

type MaybeAccessor<T> = T | Accessor<T>

export interface TextInputProps extends Omit<JSX.InputHTMLAttributes<HTMLInputElement>, 'max'> {
  label?: string
  ariaLabel?: string
  value?: string | number
  placeholder?: string
  min?: string
  max?: MaybeAccessor<string | undefined>
  step?: string
  disabled?: boolean
  onInput?: JSX.EventHandlerUnion<HTMLInputElement, InputEvent>
  onFocus?: JSX.EventHandlerUnion<HTMLInputElement, FocusEvent>
  onBlur?: JSX.EventHandlerUnion<HTMLInputElement, FocusEvent>
  onClamp?: (detail: { previousValue: string; nextValue: string }) => void
  roundOnBlur?: boolean
  class?: string
}

export function TextInput(props: TextInputProps) {
  const id = createUniqueId()
  const rest = omit(
    props,
    'label',
    'ariaLabel',
    'max',
    'onInput',
    'onFocus',
    'onBlur',
    'onClamp',
    'roundOnBlur',
    'class',
    'value',
  )
  const resolve = <T,>(value: MaybeAccessor<T> | undefined) =>
    typeof value === 'function' ? (value as Accessor<T>)() : value
  const max = () => resolve(props.max)

  const normalizeNumberValue = (value: string): { nextValue: string; adjusted: boolean } => {
    if (props.type !== 'number') return { nextValue: value, adjusted: false }

    const trimmed = value.trim()
    if (!trimmed) return { nextValue: '', adjusted: false }

    const numeric = Number(trimmed)
    if (!Number.isFinite(numeric)) return { nextValue: value, adjusted: false }

    let bounded = numeric

    if (props.min != null) {
      const minimum = Number(props.min)
      if (Number.isFinite(minimum)) bounded = Math.max(minimum, bounded)
    }

    const maximumValue = max()
    if (maximumValue != null) {
      const maximum = Number(maximumValue)
      if (Number.isFinite(maximum)) bounded = Math.min(maximum, bounded)
    }

    const step = props.step == null ? Number.NaN : Number(props.step)
    const shouldRoundToInteger = (props.roundOnBlur ?? true) && (!Number.isFinite(step) || Number.isInteger(step))
    if (shouldRoundToInteger) bounded = Math.round(bounded)

    return {
      nextValue: String(bounded),
      adjusted: bounded !== numeric || (shouldRoundToInteger && !Number.isInteger(numeric)),
    }
  }

  return (
    <div class="civup-field">
      {props.label && (
        <label class="civup-field-label" for={props.id ?? id}>
          {props.label}
        </label>
      )}
      <input
        {...rest}
        id={props.id ?? id}
        type={props.type ?? 'text'}
        aria-label={props.ariaLabel ?? props['aria-label'] ?? props.label}
        value={props.value ?? ''}
        placeholder={props.placeholder}
        min={props.min}
        max={max()}
        step={props.step}
        disabled={props.disabled}
        onInput={e => {
          if (typeof props.onInput === 'function') props.onInput(e)
        }}
        onFocus={e => {
          if (typeof props.onFocus === 'function') props.onFocus(e)
        }}
        onBlur={e => {
          const previousValue = e.currentTarget.value
          const { nextValue, adjusted } = normalizeNumberValue(previousValue)
          if (nextValue !== previousValue) {
            e.currentTarget.value = nextValue
            e.currentTarget.dispatchEvent(new Event('input', { bubbles: true }))
          }
          if (adjusted) props.onClamp?.({ previousValue, nextValue })
          if (typeof props.onBlur === 'function') props.onBlur(e)
        }}
        class={[
          'civup-text-input',
          props.type === 'number' &&
            '[&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none',
          props.class,
        ]}
      />
    </div>
  )
}
