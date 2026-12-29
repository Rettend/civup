import type { RankedRoleConfig } from '../services/ranked/roles.ts'
import { Embed } from 'discord-hono'
import { PUBLIC_RATING_BANDS, rankDivisionSuffix } from '@civup/rating'
import {
  getConfiguredDivisionLabel,
  getConfiguredRankedRoleId,
  getConfiguredRankedRoleLabel,
} from '../services/ranked/roles.ts'

const RANKED_PREVIEW_COLOR = 0xc8aa6e

export function rankedPreviewEmbeds(config: RankedRoleConfig): Embed[] {
  const fields = [...new Set(PUBLIC_RATING_BANDS.map(band => band.tier))].map(tier => {
    const bands = PUBLIC_RATING_BANDS.filter(band => band.tier === tier)
    const roleId = getConfiguredRankedRoleId(config, tier)
    return {
      name: getConfiguredRankedRoleLabel(config, bands[0]!.tier)!,
      value: bands
        .map(band => {
          const next = PUBLIC_RATING_BANDS[PUBLIC_RATING_BANDS.indexOf(band) + 1]
          const range = next ? `${band.minimum}–${next.minimum - 1} RP` : `${band.minimum}+ RP`
          const division = rankDivisionSuffix(band.division)
          const divisionRoleId = config.divisionPolicy?.roleIdsByMinimum[band.minimum]
          const label = divisionRoleId
            ? `<@&${divisionRoleId}>`
            : roleId
              ? `<@&${roleId}>${division}`
              : getConfiguredDivisionLabel(config, band.minimum)
          const padding = division ? '\u2009\u200A'.repeat(3 - division.trim().length) : ''
          return `${label}${padding} ${range}`
        })
        .join('\n'),
      inline: true,
    }
  })
  return [
    new Embed()
      .title('Rank Ladder')
      .color(RANKED_PREVIEW_COLOR)
      .fields(...fields),
  ]
}
