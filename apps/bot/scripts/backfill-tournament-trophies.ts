/* eslint-disable no-console */
import type { Database } from '@civup/db'
import { parseArgs } from 'node:util'
import { and, eq, inArray, notExists, sql } from 'drizzle-orm'
import { createDb, playerTrophies, tournamentCutPairings, tournaments } from '@civup/db'
import { buildTournamentTrophies } from '../src/services/player/trophies.ts'
import { createMaintenanceBindings, createMaintenanceClient } from './maintenance-cloudflare.ts'

type Action = 'estimate' | 'apply'

const usage = [
  'Usage: bun run --filter civup-bot backfill:tournament-trophies <estimate|apply> [flags]',
  '',
  'Flags:',
  '  --local             Use local D1 storage (default)',
  '  --remote            Use remote D1 storage',
  '  --target <name>     Select a configured target (default: CIVUP_TARGET or standard)',
  '  --database <id>     Assert the selected database name or ID; cannot retarget it',
  '  --yes               Required for remote apply',
].join('\n')

export async function backfillTournamentTrophies(db: Database, action: Action) {
  const missingAwards = (tournamentId: string | typeof tournaments.id) =>
    notExists(
      db
        .select({ id: playerTrophies.id })
        .from(playerTrophies)
        .where(and(eq(playerTrophies.source, 'tournament'), eq(playerTrophies.tournamentId, tournamentId))),
    )
  const candidates = await db
    .select({ id: tournaments.id, name: tournaments.name, updatedAt: tournaments.updatedAt })
    .from(tournaments)
    .where(and(eq(tournaments.status, 'completed'), missingAwards(tournaments.id)))

  const result = { eligibleTournaments: 0, skippedIncompleteBrackets: 0, missingTrophies: 0, addedTrophies: 0 }
  for (const tournament of candidates) {
    const pairings = await db
      .select()
      .from(tournamentCutPairings)
      .where(
        and(
          eq(tournamentCutPairings.tournamentId, tournament.id),
          inArray(tournamentCutPairings.round, ['final', 'semifinal']),
        ),
      )
    const finals = pairings.filter(pairing => pairing.round === 'final')
    if (
      finals.length === 0 ||
      finals.some(
        pairing =>
          pairing.status !== 'reported' ||
          !pairing.winnerId ||
          !pairing.playerOneId ||
          !pairing.playerTwoId ||
          (pairing.winnerId !== pairing.playerOneId && pairing.winnerId !== pairing.playerTwoId),
      )
    ) {
      result.skippedIncompleteBrackets++
      continue
    }

    const semifinals = pairings.filter(pairing => pairing.round === 'semifinal' && pairing.status === 'reported')
    const awardedAt = Math.max(...finals.map(pairing => pairing.updatedAt))
    const rows = buildTournamentTrophies(tournament, finals, semifinals, awardedAt)
    result.eligibleTournaments++
    result.missingTrophies += rows.length
    if (action === 'estimate') continue

    // Keep the check and insert in one statement so a concurrent award or tournament change wins.
    const applied = await db.run(sql`
      insert into ${playerTrophies}
        (id, player_id, event, placement, awarded_at, source, tournament_id, url, created_by, created_at)
      select value ->> '$.id', value ->> '$.playerId', value ->> '$.event', value ->> '$.placement',
        value ->> '$.awardedAt', value ->> '$.source', value ->> '$.tournamentId', value ->> '$.url',
        value ->> '$.createdBy', value ->> '$.createdAt'
      from json_each(${JSON.stringify(rows)})
      where exists (
        select 1 from ${tournaments}
        where ${tournaments.id} = ${tournament.id} and ${tournaments.status} = 'completed'
          and ${tournaments.updatedAt} = ${tournament.updatedAt}
      ) and ${missingAwards(tournament.id)}
    `)
    result.addedTrophies += applied.meta.changes
  }
  return result
}

if (import.meta.main) {
  const { positionals, values } = parseArgs({
    args: Bun.argv.slice(2),
    allowPositionals: true,
    options: {
      help: { type: 'boolean' },
      local: { type: 'boolean' },
      remote: { type: 'boolean' },
      target: { type: 'string' },
      database: { type: 'string' },
      yes: { type: 'boolean' },
    },
  })
  const [action] = positionals
  if (values.help || !action) {
    console.log(usage)
    process.exit(0)
  }
  if (positionals.length !== 1 || (action !== 'estimate' && action !== 'apply')) throw new Error(usage)
  if (values.local && values.remote) throw new Error('Choose --local or --remote.')
  if (action === 'apply' && values.remote && !values.yes) throw new Error('Remote apply requires --yes.')

  const { client, provenance } = createMaintenanceClient(values, values.remote ? 'remote' : 'local')
  const { d1 } = createMaintenanceBindings(client)
  const result = await backfillTournamentTrophies(createDb(d1), action)
  console.log(`Target: ${provenance.target} (${provenance.location})`)
  console.log(`Tournaments missing trophies: ${result.eligibleTournaments}`)
  console.log(`Tournaments skipped for incomplete brackets: ${result.skippedIncompleteBrackets}`)
  console.log(`Trophies to add: ${result.missingTrophies}`)
  if (action === 'apply') console.log(`Trophies added: ${result.addedTrophies}`)
}
