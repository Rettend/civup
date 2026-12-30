export class ArchiveError extends Error {
  constructor(
    message: string,
    public readonly status: 400 | 403 | 404 | 409 | 413 | 503 = 400,
  ) {
    super(message)
  }
}

/**
 * Picks ONE completed recording per attempt, the one with the broadest coverage. Never sum
 * independently captured telemetry. Deterministic source hashes break equal-coverage ties.
 * Aliases: s = game_analysis_sources, j = game_analysis_jobs.
 */
export const SELECTED_ANALYSIS_ORDER = 'j.turn_count DESC,s.sha256,j.parser_version DESC'

export async function archiveHash(value: string | Uint8Array): Promise<string> {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  const hash = await crypto.subtle.digest('SHA-256', bytes as BufferSource)
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('')
}

export function archiveText(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,100}$/.test(value)
}

/** No arbitrary detail keys, labels, paths or observed identities enter public milestones. */
export function publicArchiveEventDetails(details: Record<string, unknown>): Record<string, number | boolean> {
  return Object.fromEntries(
    [
      'hash',
      'itemHash',
      'districtType',
      'unitType',
      'boosted',
      'population',
      'research',
      'previousValue',
      'currentValue',
      'cityId',
      'unitId',
      'governorType',
      'previousOwner',
      'previousGovernment',
      'currentPantheon',
      'currentGovernment',
      'currentHasGoldenAge',
      'currentHasDarkAge',
      'previousHasGoldenAge',
      'previousHasDarkAge',
    ].flatMap(key => {
      const value = details[key]
      return typeof value === 'number' || typeof value === 'boolean' ? [[key, value]] : []
    }),
  )
}
