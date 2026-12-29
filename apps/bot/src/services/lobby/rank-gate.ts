import type { RankedRoleDisplay } from '../ranked/role-display.ts'
import type { RankedRoleConfig } from '../ranked/roles.ts'
import type { LobbyState } from './types.ts'
import type { CompetitiveTier } from '@civup/game'
import { competitiveTierMeetsMaximum, competitiveTierMeetsMinimum } from '@civup/game'
import { buildRankedRoleVisuals } from '../ranked/roles.ts'

export function getLobbyRankGateError(
  lobby: Pick<LobbyState, 'minRole' | 'maxRole'>,
  config: RankedRoleConfig,
  currentTier: CompetitiveTier | null,
  display?: Map<string, RankedRoleDisplay>,
): string | null {
  const visuals = buildRankedRoleVisuals(config, display)
  if (!competitiveTierMeetsMinimum(currentTier, lobby.minRole)) {
    const label = visuals.find(option => option.tier === lobby.minRole)?.label ?? 'that rank'
    return `This lobby requires at least ${label}.`
  }
  if (!competitiveTierMeetsMaximum(currentTier, lobby.maxRole)) {
    const label = visuals.find(option => option.tier === lobby.maxRole)?.label ?? 'that rank'
    return `This lobby allows up to ${label}.`
  }
  return null
}
