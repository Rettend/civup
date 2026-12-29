import { Show } from 'solid-js'
import { resolveAssetUrl } from '../../lib/asset-url'
import './stats.css'

export function PortraitImage(props: { name: string; portraitUrl?: string }) {
  return (
    <Show when={props.portraitUrl} fallback={<span aria-hidden="true">{props.name.slice(0, 1)}</span>}>
      {url => <img src={resolveAssetUrl(url())} alt="" loading="lazy" />}
    </Show>
  )
}

/** A leader portrait without a link, drawn from a name and picture alone. */
export function Portrait(props: { name: string; portraitUrl?: string; size: number; label: string; banned?: boolean }) {
  return (
    <span
      class="cu-portrait"
      data-size={props.size}
      data-banned={props.banned || undefined}
      role="img"
      aria-label={props.label}
    >
      <PortraitImage name={props.name} portraitUrl={props.portraitUrl} />
    </span>
  )
}
