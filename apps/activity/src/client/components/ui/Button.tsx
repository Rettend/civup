import type { JSX } from '@solidjs/web'
import { omit } from 'solid-js'
import './controls.css'

export type ButtonVariant = 'primary' | 'secondary' | 'quiet' | 'danger'
export type ButtonSize = 'sm' | 'md' | 'lg'

export interface ButtonProps extends JSX.ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
}

export function Button(local: ButtonProps) {
  const rest = omit(local, 'variant', 'size', 'class', 'children')

  return (
    <button type="button" class={[buttonClass(local.variant, local.size), local.class]} {...rest}>
      {local.children}
    </button>
  )
}

/** The button look for links and other elements that act as buttons. */
export function buttonClass(variant: ButtonVariant = 'secondary', size: ButtonSize = 'md') {
  return `civup-button civup-button-${variant} civup-button-${size}`
}
