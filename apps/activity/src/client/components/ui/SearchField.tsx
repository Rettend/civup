import type { TextInputProps } from './TextInput'
import { omit } from 'solid-js'
import { TextInput } from './TextInput'

export function SearchField(props: TextInputProps) {
  const rest = omit(props, 'type')
  return (
    <div class="civup-search-field">
      <TextInput {...rest} type="search" />
      <span class="civup-search-icon i-ph-magnifying-glass" aria-hidden="true" />
    </div>
  )
}
