/** @jsxImportSource @solidjs/web */

import type { RankedRoleOptionSnapshot } from '../src/client/stores'
import type { PublicPlayerSummary } from '@civup/session/public-statistics'
import { render } from '@solidjs/testing-library'
import { describe, expect, test } from 'vitest'
import { ScoutingRank } from '../src/client/components/stats/Scouting'
import { rankedRoleColor } from '../src/client/lib/ranked-role-color'

const OPTIONS: RankedRoleOptionSnapshot[] = [
  {
    tier: 'tier2',
    rank: 2,
    roleId: 'tier-role-2',
    label: 'Legion',
    color: '#EDAB28',
    divisions: [
      { division: 3, minimum: 1200, roleId: 'division-role-3', label: 'Legion III', color: '#123456' },
      { division: 2, minimum: 1300, roleId: 'division-role-2', label: 'Legion II', color: null },
    ],
  },
  { tier: 'tier3', rank: 3, roleId: 'tier-role-3', label: 'Gladiator', color: null },
]

describe('rankedRoleColor', () => {
  test('uses the division role, then the tier role, then neutral', () => {
    expect(rankedRoleColor(OPTIONS, 'tier2', { division: 3 })).toBe('#123456')
    expect(rankedRoleColor(OPTIONS, 'tier2', { minimum: 1200 })).toBe('#123456')
    expect(rankedRoleColor(OPTIONS, 'tier2', { minimum: 1300 })).toBe('#EDAB28')
    expect(rankedRoleColor(OPTIONS, 'tier2')).toBe('#EDAB28')
    expect(rankedRoleColor(OPTIONS, 'tier3')).toBeNull()
    expect(rankedRoleColor(OPTIONS, 'tier1')).toBeNull()
    expect(rankedRoleColor([], 'tier2')).toBeNull()
  })
})

describe('ScoutingRank', () => {
  const card = {
    rank: { tier: 'tier2', label: 'Legion III', divisionMinimum: 1200, system: 'rp', rating: null },
  } as unknown as PublicPlayerSummary
  const iconColor = (container: HTMLElement) =>
    (container.querySelector('.cu-rank-icon') as HTMLElement | null)?.style.color

  test('colors the rank icon with the given live role color', () => {
    const { container } = render(() => <ScoutingRank card={card} color="#123456" />)
    expect(iconColor(container)?.toUpperCase()).toBe('#123456')
  })

  test('shows a neutral icon when the role color is unknown', () => {
    const { container } = render(() => <ScoutingRank card={card} color={null} />)
    expect(iconColor(container)?.toUpperCase()).toBe('#979C9F')
  })
})
