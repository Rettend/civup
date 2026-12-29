import type { ParentProps } from 'solid-js'
import { Show } from 'solid-js'
import { getLeaderFullPortraitUrl } from '../../lib/leader-full-portrait'
import { leaderInfo } from './format'
import './stats.css'

/** Page header (profile, match, leader) in large type over the leader's full art fading in from the right. */
export function Banner(
  props: ParentProps<{ leaderId?: string | null; version?: string | null; class?: string; busy?: boolean }>,
) {
  const art = () => {
    const leader = leaderInfo(props.leaderId, props.version)
    return leader ? getLeaderFullPortraitUrl(leader) : null
  }
  return (
    <header class={['cu-banner', props.class]} aria-busy={props.busy ? 'true' : undefined}>
      <Show when={art()}>
        {url => (
          <div class="cu-banner-art" aria-hidden="true">
            <img src={url()} alt="" />
          </div>
        )}
      </Show>
      <div class="cu-banner-content">{props.children}</div>
    </header>
  )
}
