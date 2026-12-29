import type { JSX } from '@solidjs/web'
import { createUniqueId, Show } from 'solid-js'
import { IconButton } from './IconButton'
import './controls.css'

/** Modal dialog on the native element: focus stays inside, Escape and the close button call `onClose`. */
export function Dialog(props: {
  open: boolean
  title: JSX.Element
  closeLabel: string
  onClose: () => void
  children: JSX.Element
  wide?: boolean
}) {
  const titleId = createUniqueId()
  return (
    <Show when={props.open}>
      <dialog
        ref={element => {
          queueMicrotask(() => {
            if (!element.isConnected || element.open) return
            if (typeof element.showModal === 'function') element.showModal()
            else element.setAttribute('open', '')
          })
        }}
        class="civup-dialog"
        data-wide={props.wide || undefined}
        aria-labelledby={titleId}
        onCancel={event => {
          event.preventDefault()
          props.onClose()
        }}
        onClick={event => {
          if (event.target === event.currentTarget) props.onClose()
        }}
      >
        <div class="civup-dialog-header">
          <h2 id={titleId}>{props.title}</h2>
          <IconButton label={props.closeLabel} side="left" onClick={() => props.onClose()}>
            <span class="i-ph:x" aria-hidden="true" />
          </IconButton>
        </div>
        <div class="civup-dialog-body">{props.children}</div>
      </dialog>
    </Show>
  )
}
