// @unocss-include: the icon classes below are only referenced here.
import { rankEmblem, UNRANKED_COLOR } from '~/client/components/stats/rank-map'
import { cn } from '~/client/lib/css'

const ANY_RANK_ICON = 'i-ph:users-three-duotone'
const GENERIC_RANK_ICON = 'i-ph:medal-duotone'

/** The rank's small icon; tiers past the shared emblems get a generic one, and no tier means any rank. */
export function rankRoleIconClass(tier: string | null): string {
  if (!tier) return ANY_RANK_ICON
  return rankEmblem(tier)?.icon ?? GENERIC_RANK_ICON
}

/** Rank icon in the server's live role color, or a neutral gray when the color is unknown. */
export function RankRoleIcon(props: { tier: string | null; color: string | null; class?: string }) {
  return (
    <span
      data-rank-icon={props.tier ?? 'any'}
      class={cn('inline-block size-4 shrink-0', rankRoleIconClass(props.tier), props.class)}
      style={{ color: props.color ?? UNRANKED_COLOR }}
      aria-hidden="true"
    />
  )
}
