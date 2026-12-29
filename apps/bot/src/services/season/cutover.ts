import type { PublicTier } from '@civup/rating'

type Value = string | number | null
export type MaintenanceRow = Record<string, Value>
export interface CutoverSource {
  generation: number
  season: MaintenanceRow
  ratings: MaintenanceRow[]
  closingTiers: Record<string, PublicTier>
}

export const CUTOVER_EVIDENCE = {
  gamesPlayed: 'games_played',
  wins: 'wins',
  importedGames: 'imported_games',
  effectiveGames: 'effective_games',
  winsVsTier1: 'wins_vs_tier_1',
  winsVsTier2Plus: 'wins_vs_tier_2_plus',
  effectiveWinsVsTier1: 'effective_wins_vs_tier_1',
  effectiveWinsVsTier2Plus: 'effective_wins_vs_tier_2_plus',
} as const
export const CUTOVER_SCOPES = ['global', 'duel', 'duo', 'squad', 'ffa', 'red-death'] as const
export const maintenanceQuote = (value: string) => `'${value.replaceAll("'", "''")}'`
export const maintenanceGuard = (condition: string) =>
  `SELECT CASE WHEN ${condition} THEN 1 ELSE json_extract('Stale season maintenance source', '$') END AS valid`

function identifier(value: string): string {
  if (!/^[a-z_][a-z_0-9]*$/.test(value)) throw new Error('Invalid maintenance SQL identifier.')
  return `"${value}"`
}

/** JSON chunks keep both the bind count and statement size bounded. */
export function maintenanceChunks(rows: MaintenanceRow[], build: (json: string) => string): string[] {
  const output: string[] = []
  let chunk: MaintenanceRow[] = []
  for (const row of rows) {
    if (Object.values(row).some(value => typeof value === 'number' && !Number.isFinite(value)))
      throw new Error('Non-finite maintenance value.')
    const candidate = [...chunk, row]
    if (new TextEncoder().encode(build(maintenanceQuote(JSON.stringify(candidate)))).length > 90_000) {
      if (!chunk.length) throw new Error('One maintenance row exceeds the statement limit.')
      output.push(build(maintenanceQuote(JSON.stringify(chunk))))
      chunk = [row]
    } else chunk = candidate
  }
  if (chunk.length) output.push(build(maintenanceQuote(JSON.stringify(chunk))))
  return output
}

export function maintenanceInsert(table: string, rows: MaintenanceRow[], suffix = ''): string[] {
  if (!rows.length) return []
  const columns = Object.keys(rows[0]!)
  if (rows.some(row => JSON.stringify(Object.keys(row)) !== JSON.stringify(columns)))
    throw new Error('Inconsistent maintenance row shape.')
  return maintenanceChunks(
    rows,
    json =>
      `INSERT INTO ${identifier(table)} (${columns.map(identifier).join(',')}) SELECT ${columns.map(column => `json_extract(value, '$.${column}')`).join(',')} FROM json_each(${json}) WHERE 1 ${suffix}`,
  )
}

export function maintenanceRowGuards(table: string, keys: string[], rows: MaintenanceRow[]): string[] {
  if (!rows.length) return []
  const columns = Object.keys(rows[0]!)
  return maintenanceChunks(rows, json =>
    maintenanceGuard(
      `NOT EXISTS(SELECT 1 FROM json_each(${json}) expected LEFT JOIN ${identifier(table)} actual ON ${keys.map(key => `actual.${identifier(key)} IS json_extract(expected.value, '$.${key}')`).join(' AND ')} WHERE actual.${identifier(keys[0]!)} IS NULL OR ${columns.map(column => `actual.${identifier(column)} IS NOT json_extract(expected.value, '$.${column}')`).join(' OR ')})`,
    ),
  )
}

export function pausedMaintenanceGuard(generation: number): string {
  if (!Number.isSafeInteger(generation) || generation < 0) throw new Error('Invalid maintenance generation.')
  return maintenanceGuard(
    `EXISTS(SELECT 1 FROM rating_maintenance WHERE id = 1 AND state = 'paused' AND generation = ${generation}) AND NOT EXISTS(SELECT 1 FROM rating_mutation_leases)`,
  )
}

export function validateMaintenanceStatements(statements: string[]): void {
  if (statements.length > 500 || statements.some(statement => new TextEncoder().encode(statement).length > 100_000))
    throw new Error('Season maintenance exceeds atomic database limits. Do not split the cutover into partial applies.')
}
