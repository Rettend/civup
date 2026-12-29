import type { BadgeContent } from './badges'
import type { PublicGameKeyword, PublicPlayerTag } from './profile-data'
import { For, Show } from 'solid-js'
import { Tooltip } from '../ui/Tooltip'
import { keywordBadge, tagBadge } from './badges'
import './stats.css'

/** A game keyword or player tag: icon and short label. The tooltip names it and states the fact behind it. */
export function Badge(props: { badge: BadgeContent; iconOnly?: boolean }) {
  const image = () => !props.badge.icon.startsWith('i-')
  return (
    <Tooltip
      content={
        <span class="cu-badge-fact">
          <strong>{props.badge.label}</strong>
          <For each={props.badge.fact}>{line => <span>{line}</span>}</For>
        </span>
      }
    >
      {trigger => (
        <span
          {...trigger}
          class="cu-badge"
          data-icon-only={props.iconOnly || undefined}
          tabindex="0"
          aria-label={props.iconOnly ? props.badge.label : undefined}
        >
          <Show when={image()} fallback={<span class={['cu-badge-icon', props.badge.icon]} aria-hidden="true" />}>
            <img class="cu-badge-icon" src={props.badge.icon} alt="" />
          </Show>
          <Show when={!props.iconOnly}>
            <span class="cu-badge-label">{props.badge.label}</span>
          </Show>
        </span>
      )}
    </Tooltip>
  )
}

export function KeywordBadges(props: { keywords: readonly PublicGameKeyword[] | undefined; limit?: number }) {
  const badges = () =>
    (props.keywords ?? [])
      .slice(0, props.limit ?? 2)
      .map(keywordBadge)
      .filter((badge): badge is BadgeContent => !!badge)
  return (
    <Show when={badges().length}>
      <span class="cu-badges">
        <For each={badges()}>{badge => <Badge badge={badge} />}</For>
      </span>
    </Show>
  )
}

export function TagBadges(props: { tags: readonly PublicPlayerTag[] | undefined; limit?: number; iconOnly?: boolean }) {
  const badges = () =>
    (props.tags ?? [])
      .slice(0, props.limit ?? 3)
      .map(tagBadge)
      .filter((badge): badge is BadgeContent => !!badge)
  return (
    <Show when={badges().length}>
      <span class="cu-badges">
        <For each={badges()}>{badge => <Badge badge={badge} iconOnly={props.iconOnly} />}</For>
      </span>
    </Show>
  )
}
