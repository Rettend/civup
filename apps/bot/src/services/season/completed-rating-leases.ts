export type CompletedLeaseRow = Record<string, string | number | null>
export type CompletedLeaseSource = Record<string, CompletedLeaseRow[]>
export interface LeaseRecoveryStatement {
  sql: string
  params: (string | number | null)[]
}

export const COMPLETED_RATING_LEASE_MIN_AGE_MS = 15 * 60_000
export const completedLeaseSourceTables = {
  matches: ['matches', 'id'],
  reports: ['season_match_reports', 'match_id'],
  sessions: ['session_directory', 'match_id'],
  participants: ['match_participants', 'match_id'],
  events: ['player_rating_events', 'match_id'],
  civ: ['match_civ_stat_contributions', 'match_id'],
  playerCiv: ['match_player_civ_stat_contributions', 'match_id'],
} as const

export function quoteLeaseSourceIdentifier(identifier: string): string {
  if (!/^[a-z_][a-z0-9_]*$/.test(identifier)) throw new Error('Invalid database identifier.')
  return `"${identifier}"`
}

/** D1 has a lower expression-depth limit than local SQLite. */
function balancedAnd(predicates: readonly string[]): string {
  if (!predicates.length) return '1'
  if (predicates.length === 1) return predicates[0]!
  const middle = Math.floor(predicates.length / 2)
  return `(${balancedAnd(predicates.slice(0, middle))} AND ${balancedAnd(predicates.slice(middle))})`
}

/** Compare every captured field and the row count in the deletion's transaction. */
export function exactLeaseSourceGuard(
  table: string,
  key: string,
  ids: string[],
  rows: CompletedLeaseRow[],
): LeaseRecoveryStatement {
  const columns = Object.keys(rows[0] ?? {})
  if (!columns.length) throw new Error('A completed report source cannot be empty.')
  if (rows.some(row => JSON.stringify(Object.keys(row)) !== JSON.stringify(columns)))
    throw new Error('Inconsistent source columns.')
  return {
    sql: `SELECT CASE WHEN (SELECT count(*) FROM ${quoteLeaseSourceIdentifier(table)} WHERE ${quoteLeaseSourceIdentifier(key)} IN (SELECT value FROM json_each(?)))=? AND NOT EXISTS(SELECT 1 FROM json_each(?) expected WHERE NOT EXISTS(SELECT 1 FROM ${quoteLeaseSourceIdentifier(table)} actual WHERE ${balancedAnd(columns.map((column, i) => `actual.${quoteLeaseSourceIdentifier(column)} IS json_extract(expected.value,'$[${i}]')`))})) THEN 1 ELSE json_extract('Reviewed rating operation changed','$') END AS valid`,
    params: [JSON.stringify(ids), rows.length, JSON.stringify(rows.map(row => columns.map(column => row[column])))],
  }
}

export function validateCompletedLeaseSource(data: CompletedLeaseSource, leaseIds: string[], now: number) {
  if (
    !Number.isFinite(now) ||
    !leaseIds.length ||
    new Set(leaseIds).size !== leaseIds.length ||
    data.leases?.length !== leaseIds.length ||
    data.leases.some(row => !leaseIds.includes(String(row.id)))
  )
    throw new Error('Every selected unfinished operation must still exist exactly once.')
  // This is a settling window, not lease expiration or proof of completion.
  // Every persisted result component must independently establish completion.
  if (
    data.leases.some(
      row =>
        typeof row.created_at !== 'number' ||
        !Number.isFinite(row.created_at) ||
        now - row.created_at < COMPLETED_RATING_LEASE_MIN_AGE_MS,
    )
  )
    throw new Error('A selected operation is too recent to review for recovery.')
  const matchIds = [...new Set(data.leases.map(row => String(row.match_id)))]
  for (const id of matchIds) {
    const matches = data.matches?.filter(row => row.id === id) ?? []
    const reports = data.reports?.filter(row => row.match_id === id) ?? []
    const sessions = data.sessions?.filter(row => row.match_id === id) ?? []
    const participants = data.participants?.filter(row => row.match_id === id) ?? []
    const events = data.events?.filter(row => row.match_id === id) ?? []
    const match = matches[0]
    const report = reports[0]
    if (
      matches.length !== 1 ||
      match?.status !== 'completed' ||
      typeof match.completed_at !== 'number' ||
      !Number.isFinite(match.completed_at) ||
      reports.length !== 1 ||
      report?.cancelled_at !== null ||
      report?.season_id !== match.season_id ||
      report?.accepted_at !== match.completed_at ||
      typeof report?.sequence !== 'number' ||
      !Number.isSafeInteger(report.sequence) ||
      sessions.length !== 1 ||
      sessions[0]?.phase !== 'reported'
    )
      throw new Error(`Match ${id} does not have a fully saved, uncancelled result and closed session.`)
    const mode =
      match.game_mode === '1v1'
        ? 'duel'
        : match.game_mode === '2v2'
          ? 'duo'
          : match.game_mode === 'ffa'
            ? 'ffa'
            : ['3v3', '4v4', '5v5', '6v6'].includes(String(match.game_mode))
              ? 'squad'
              : null
    if (
      !mode ||
      participants.length < 2 ||
      new Set(participants.map(row => row.player_id)).size !== participants.length ||
      events.length !== participants.length * 2
    )
      throw new Error(`Match ${id} has incomplete players or rating events.`)
    for (const participant of participants) {
      const saved = events.filter(row => row.player_id === participant.player_id)
      const scoped = saved.find(row => row.mode === mode)
      if (
        participant.placement == null ||
        saved.length !== 2 ||
        !scoped ||
        !saved.some(row => row.mode === 'global') ||
        saved.some(
          row =>
            row.season_id !== match.season_id ||
            row.public_sequence !== report.sequence ||
            typeof row.public_rating_before !== 'number' ||
            !Number.isFinite(row.public_rating_before) ||
            typeof row.public_rating_after !== 'number' ||
            !Number.isFinite(row.public_rating_after),
        ) ||
        ['rating_before_mu', 'rating_before_sigma', 'rating_after_mu', 'rating_after_sigma'].some(
          key =>
            typeof participant[key] !== 'number' ||
            !Number.isFinite(participant[key]) ||
            participant[key] !== scoped[key],
        )
      )
        throw new Error(`Match ${id} has incomplete or conflicting saved rating changes.`)
    }
    if (
      data.civ?.filter(row => row.match_id === id).length !== 1 ||
      data.playerCiv?.filter(row => row.match_id === id).length !== 1
    )
      throw new Error(`Match ${id} still needs its statistics saved.`)
  }
  return matchIds
}

export function completedLeaseRecoveryStatements(
  data: CompletedLeaseSource,
  leaseIds: string[],
  matchIds: string[],
  /** Runtime captures the whole same-match cohort, including any concurrent writer. */
  guardMatchLeaseCohort = false,
): LeaseRecoveryStatement[] {
  return [
    exactLeaseSourceGuard(
      'rating_mutation_leases',
      guardMatchLeaseCohort ? 'match_id' : 'id',
      guardMatchLeaseCohort ? matchIds : leaseIds,
      data.leases!,
    ),
    ...Object.entries(completedLeaseSourceTables).map(([name, [table, key]]) =>
      exactLeaseSourceGuard(table, key, matchIds, data[name]!),
    ),
    {
      sql: 'DELETE FROM rating_mutation_leases WHERE id IN (SELECT value FROM json_each(?))',
      params: [JSON.stringify(leaseIds)],
    },
  ]
}
