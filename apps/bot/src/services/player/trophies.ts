import type { Database, tournamentCutPairings } from '@civup/db'
import type { PublicTrophy } from '@civup/session/public-statistics'
import { count, desc, eq, and } from 'drizzle-orm'
import { playerTrophies, playerTrophyAudit, players } from '@civup/db'
import { getCurrentAppModerator } from '../account/moderators.ts'

export const TROPHY_EVENT_MAX_LENGTH = 80
export const TROPHY_MAX_PLACEMENT = 64
export const TROPHY_URL_MAX_LENGTH = 500
export const TROPHIES_PER_PLAYER = 50
/** Civ VI's release; no event can be older. */
const FIRST_TROPHY_DATE = Date.UTC(2016, 9, 21)
const DAY_MS = 24 * 60 * 60 * 1000

type TrophyResult<T> = ({ ok: true } & T) | { error: string; status: 400 | 403 | 404 | 409 | 503 }

type TrophyPairing = Pick<typeof tournamentCutPairings.$inferSelect, 'playerOneId' | 'playerTwoId' | 'winnerId'>

function tournamentTrophiesFilter(tournamentId: string) {
  return and(eq(playerTrophies.source, 'tournament'), eq(playerTrophies.tournamentId, tournamentId))
}

export function deleteTournamentTrophies(db: Database, tournamentId: string) {
  return db.delete(playerTrophies).where(tournamentTrophiesFilter(tournamentId))
}

export function renameTournamentTrophies(db: Database, tournamentId: string, event: string) {
  return db.update(playerTrophies).set({ event }).where(tournamentTrophiesFilter(tournamentId))
}

export function buildTournamentTrophies(
  tournament: { id: string; name: string },
  finals: TrophyPairing[],
  semifinals: TrophyPairing[],
  now: number,
) {
  const rows: (typeof playerTrophies.$inferInsert)[] = []
  const add = (playerId: string | null, placement: number) => {
    if (playerId == null) return
    rows.push({
      id: crypto.randomUUID(),
      playerId,
      event: tournament.name,
      placement,
      awardedAt: now,
      source: 'tournament',
      tournamentId: tournament.id,
      url: null,
      createdBy: 'tournament',
      createdAt: now,
    })
  }
  const addLoser = (pairing: TrophyPairing, placement: number) => {
    if (!pairing.winnerId) return
    if (pairing.winnerId === pairing.playerOneId) add(pairing.playerTwoId, placement)
    else if (pairing.winnerId === pairing.playerTwoId) add(pairing.playerOneId, placement)
  }

  for (const pairing of finals) {
    add(pairing.winnerId, 1)
    addLoser(pairing, 2)
  }
  for (const pairing of semifinals) addLoser(pairing, 3)

  return rows
}

export function replaceTournamentTrophies(
  db: Database,
  tournament: { id: string; name: string },
  finals: TrophyPairing[],
  semifinals: TrophyPairing[],
  now: number,
) {
  const rows = buildTournamentTrophies(tournament, finals, semifinals, now)
  const remove = deleteTournamentTrophies(db, tournament.id)
  return rows.length > 0 ? [remove, db.insert(playerTrophies).values(rows)] : [remove]
}

/** A player's trophies, newest first. One indexed read, capped at `TROPHIES_PER_PLAYER`. */
export async function listPlayerTrophies(db: Database, playerId: string): Promise<PublicTrophy[]> {
  const rows = await db
    .select()
    .from(playerTrophies)
    .where(eq(playerTrophies.playerId, playerId))
    .orderBy(desc(playerTrophies.awardedAt), desc(playerTrophies.createdAt))
    .limit(TROPHIES_PER_PLAYER)
  return rows.map(row => ({
    id: row.id,
    event: row.event,
    placement: row.placement,
    awardedAt: row.awardedAt,
    source: row.source,
    url: row.url,
  }))
}

export async function addPlayerTrophy(
  db: Database,
  actorPlayerId: string,
  playerId: string,
  input: { event?: unknown; placement?: unknown; awardedAt?: unknown; url?: unknown },
  now = Date.now(),
): Promise<TrophyResult<{ trophy: PublicTrophy }>> {
  const actorAccountId = await getCurrentAppModerator(db, actorPlayerId)
  if (!actorAccountId) return { error: 'Only CivUp moderators can give trophies.', status: 403 }

  const event = typeof input.event === 'string' ? input.event.trim() : ''
  if (!event || event.length > TROPHY_EVENT_MAX_LENGTH)
    return { error: `Give the event a name of up to ${TROPHY_EVENT_MAX_LENGTH} characters.`, status: 400 }
  const { placement, awardedAt } = input
  if (
    typeof placement !== 'number' ||
    !Number.isInteger(placement) ||
    placement < 1 ||
    placement > TROPHY_MAX_PLACEMENT
  )
    return { error: `Choose a placement from 1 to ${TROPHY_MAX_PLACEMENT}.`, status: 400 }
  if (
    typeof awardedAt !== 'number' ||
    !Number.isSafeInteger(awardedAt) ||
    awardedAt < FIRST_TROPHY_DATE ||
    awardedAt > now + DAY_MS
  )
    return { error: 'Choose the date the event ended, from 2016 until today.', status: 400 }
  const url = typeof input.url === 'string' ? input.url.trim() : null
  if (input.url != null && (!url || url.length > TROPHY_URL_MAX_LENGTH || !/^https:\/\/\S+$/.test(url)))
    return {
      error: `Use a link that starts with https:// and is up to ${TROPHY_URL_MAX_LENGTH} characters.`,
      status: 400,
    }

  const [[player], [existing]] = await Promise.all([
    db.select({ id: players.id }).from(players).where(eq(players.id, playerId)).limit(1),
    db.select({ total: count() }).from(playerTrophies).where(eq(playerTrophies.playerId, playerId)),
  ])
  if (!player) return { error: 'Player not found.', status: 404 }
  if ((existing?.total ?? 0) >= TROPHIES_PER_PLAYER)
    return { error: `A player can have up to ${TROPHIES_PER_PLAYER} trophies. Remove one first.`, status: 409 }

  const id = crypto.randomUUID()
  const trophy = {
    id,
    playerId,
    event,
    placement,
    awardedAt,
    source: 'moderator' as const,
    tournamentId: null,
    url,
    createdBy: actorAccountId,
    createdAt: now,
  }
  try {
    await db.batch([
      db.insert(playerTrophies).values(trophy),
      db.insert(playerTrophyAudit).values({
        id: crypto.randomUUID(),
        trophyId: id,
        playerId,
        actorAccountId,
        action: 'add',
        event,
        placement,
        awardedAt,
        reason: null,
        createdAt: now,
      }),
    ])
  } catch (error) {
    console.error('[trophies] add failed', playerId, error)
    return { error: 'Could not save this trophy. Check the player page before trying again.', status: 503 }
  }
  return { ok: true, trophy: { id, event, placement, awardedAt, source: 'moderator', url } }
}

export async function removePlayerTrophy(
  db: Database,
  actorPlayerId: string,
  playerId: string,
  trophyId: string,
  reason: unknown,
  now = Date.now(),
): Promise<TrophyResult<unknown>> {
  const actorAccountId = await getCurrentAppModerator(db, actorPlayerId)
  if (!actorAccountId) return { error: 'Only CivUp moderators can remove trophies.', status: 403 }
  const trimmed = typeof reason === 'string' ? reason.trim() : ''
  if (!trimmed || trimmed.length > 1000) return { error: 'Give a reason of up to 1,000 characters.', status: 400 }

  const [trophy] = await db
    .select()
    .from(playerTrophies)
    .where(and(eq(playerTrophies.id, trophyId), eq(playerTrophies.playerId, playerId)))
    .limit(1)
  if (!trophy) return { error: 'Trophy not found.', status: 404 }
  try {
    await db.batch([
      db.delete(playerTrophies).where(eq(playerTrophies.id, trophyId)),
      db.insert(playerTrophyAudit).values({
        id: crypto.randomUUID(),
        trophyId,
        playerId,
        actorAccountId,
        action: 'remove',
        event: trophy.event,
        placement: trophy.placement,
        awardedAt: trophy.awardedAt,
        reason: trimmed,
        createdAt: now,
      }),
    ])
  } catch (error) {
    console.error('[trophies] remove failed', playerId, trophyId, error)
    return { error: 'Could not remove this trophy. Check the player page before trying again.', status: 503 }
  }
  return { ok: true }
}
