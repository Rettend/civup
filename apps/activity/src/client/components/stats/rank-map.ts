// @unocss-include: the icon classes below are only referenced here.
import { t } from '../../client/i18n'

/** Shared rank map. Tiers come from the configured ladder; labels come from the server. */
export const RANK_EMBLEMS = {
  champion: { icon: 'i-ph:crown-cross-duotone', color: '#B81717' },
  tier1: { icon: 'i-ph:crown-simple-duotone', color: '#C92A2A' },
  tier2: { icon: 'i-ph:flag-banner-duotone', color: '#EDAB28' },
  tier3: { icon: 'i-ph:sword-duotone', color: '#DE925C' },
  tier4: { icon: 'i-ph:shield-chevron-duotone', color: '#70BCE8' },
  tier5: { icon: 'i-ph:grains-duotone', color: '#E995D2' },
} as const

export const UNRANKED_COLOR = '#979C9F'

export type RankTier = keyof typeof RANK_EMBLEMS

export interface RankInfo {
  tier: string | null
  label: string | null
  /** A top Elite player on the ladder; shown with the Champion emblem instead of the tier's. */
  champion?: boolean
}

export function rankEmblem(tier: string | null | undefined) {
  return tier && tier in RANK_EMBLEMS ? RANK_EMBLEMS[tier as RankTier] : null
}

/** The large sculpted emblem for a tier, one file per key of the rank map, including `champion`. */
export function rankCrestUrl(tier: string | null | undefined) {
  return rankEmblem(tier) ? `/assets/ranks/${tier}.svg` : null
}

/** Rank order for comparing two ranks on one ladder; unranked is 0. Champion is a mark on Elite, not a rank. */
export function rankOrder(tier: string | null | undefined) {
  const match = tier ? /^tier([1-5])$/.exec(tier) : null
  return match ? 6 - Number(match[1]) : 0
}

/** Leaderboard ladders used by profile ratings. Game modes such as 2v2 use `modeLabel` from the match. */
export function ladderName(mode: string) {
  switch (mode) {
    case 'overall':
      return t('stats_overall')
    case 'duel':
      return t('stats_duel')
    case 'duo':
      return t('stats_duo')
    case 'squad':
      return t('stats_squad')
    case 'ffa':
      return 'FFA'
    case 'red-death':
      return 'Red Death'
    default:
      return mode
  }
}
