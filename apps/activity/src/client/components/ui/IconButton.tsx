import type { FloatingSide } from './floating-position'
import type { JSX } from '@solidjs/web'
import { omit } from 'solid-js'
import { Tooltip } from './Tooltip'
import './controls.css'

export interface IconButtonProps extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
  /** The accessible name. It is not shown as a tooltip; icons should speak for themselves. */
  label: string
  /** A tooltip for information the icon cannot show, such as why the button is disabled. */
  tooltip?: JSX.Element
  side?: FloatingSide
  /** The colour on hover, or at rest for ghost and outline buttons. */
  tone?: 'neutral' | 'danger' | 'accent'
  size?: 'xs' | 'sm' | 'md' | 'lg'
  /** `ghost` shows a background on hover, `outline` adds a frame, and `plain` only changes colour. */
  variant?: 'ghost' | 'outline' | 'plain'
}

export function IconButton(props: IconButtonProps) {
  const rest = omit(
    props,
    'label',
    'tooltip',
    'side',
    'tone',
    'size',
    'variant',
    'class',
    'children',
    'aria-describedby',
  )
  return (
    <Tooltip
      content={props.tooltip}
      disabled={props.tooltip == null || props.tooltip === ''}
      side={props.side}
      describedBy={typeof props['aria-describedby'] === 'string' ? props['aria-describedby'] : undefined}
    >
      {trigger => (
        <button
          type="button"
          {...rest}
          {...trigger}
          aria-label={props.label}
          class={['civup-icon-button', props.class]}
          data-tone={props.tone ?? 'neutral'}
          data-size={props.size ?? 'md'}
          data-variant={props.variant ?? 'ghost'}
        >
          {props.children}
        </button>
      )}
    </Tooltip>
  )
}
