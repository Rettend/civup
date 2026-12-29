import type { RankedRoleOptionSnapshot } from '../stores/connection-store'

/** The division role's live color, then the tier role's, then null for neutral. */
export function rankedRoleColor(
  options: readonly RankedRoleOptionSnapshot[],
  tier: string | null | undefined,
  division: { division?: number | null; minimum?: number | null } = {},
): string | null {
  if (!tier) return null
  const option = options.find(candidate => candidate.tier === tier)
  if (!option) return null
  const match =
    division.division != null
      ? option.divisions?.find(entry => entry.division === division.division)
      : division.minimum != null
        ? option.divisions?.find(entry => entry.minimum === division.minimum)
        : undefined
  return match?.color ?? option.color ?? null
}
