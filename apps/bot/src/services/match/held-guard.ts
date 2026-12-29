import type { Database } from '@civup/db'
import { eq } from 'drizzle-orm'
import { heldMatchReports } from '@civup/db'

export async function getPendingResultError(db: Database, matchId: string) {
  const [pending] = await db
    .select({ id: heldMatchReports.id })
    .from(heldMatchReports)
    .where(eq(heldMatchReports.matchId, matchId))
  return pending ? { error: 'This result is still pending. Try again in a few minutes.' } : null
}
