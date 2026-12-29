import type { SessionPhase, SessionRecord } from '../../session-runtime/session-record.ts'
import type { Database } from '@civup/db'
import { and, eq, inArray, isNull, sql } from 'drizzle-orm'
import { sessionDirectory, sessionDirectoryMembers } from '@civup/db'

export const SESSION_DIRECTORY_OPEN_STALE_MS = 2 * 60 * 60 * 1000

export class SessionAdmissionError extends Error {
  constructor(
    message: string,
    readonly playerIds: readonly string[],
  ) {
    super(message)
    this.name = 'SessionAdmissionError'
  }
}

export function isSessionAdmissionError(error: unknown): error is SessionAdmissionError {
  return error instanceof SessionAdmissionError
}

/** `nameOf` gives a mention where Discord renders it, and a display name in the Activity. */
export function formatSessionAdmissionError(
  error: SessionAdmissionError,
  actorId: string,
  nameOf: (playerId: string) => string | undefined,
): string {
  if (error.playerIds.includes(actorId)) return 'You are already in another lobby or match.'
  const names = error.playerIds.flatMap(playerId => nameOf(playerId) ?? [])
  if (names.length === 0 || names.length < error.playerIds.length)
    return 'That player is already in another lobby or match.'
  return `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} already in another lobby or match.`
}

export async function releaseSessionDirectoryMembers(
  db: Database,
  sessionId: string,
  playerIds: readonly string[],
  now: number,
): Promise<void> {
  const uniquePlayerIds = [...new Set(playerIds)]
  if (uniquePlayerIds.length === 0) return
  await db
    .update(sessionDirectoryMembers)
    .set({ leftAt: now, updatedAt: now })
    .where(
      and(
        eq(sessionDirectoryMembers.sessionId, sessionId),
        inArray(sessionDirectoryMembers.playerId, uniquePlayerIds),
        isNull(sessionDirectoryMembers.leftAt),
      ),
    )
}

export async function restoreSessionDirectoryMembers(
  db: Database,
  sessionId: string,
  playerIds: readonly string[],
  now: number,
): Promise<void> {
  const uniquePlayerIds = [...new Set(playerIds)]
  if (uniquePlayerIds.length === 0) return
  await db
    .update(sessionDirectoryMembers)
    .set({ leftAt: null, updatedAt: now })
    .where(
      and(eq(sessionDirectoryMembers.sessionId, sessionId), inArray(sessionDirectoryMembers.playerId, uniquePlayerIds)),
    )
}

// Called only while the canonical owner's command queue is held, after recovery.
// Scope the repair to the observed claim; never release another session's admission.
export async function releaseObsoleteSessionDirectoryMember(
  db: Database,
  record: SessionRecord | null,
  observed: { sessionId: string; playerId: string; updatedAt: number; joinedAt: number },
): Promise<boolean> {
  if (
    record &&
    isLiveMembershipPhase(record.phase) &&
    record.roster.participants.some(p => p.playerId === observed.playerId)
  )
    return false
  await db
    .update(sessionDirectoryMembers)
    .set({ leftAt: Date.now(), updatedAt: Date.now() })
    .where(
      and(
        eq(sessionDirectoryMembers.sessionId, observed.sessionId),
        eq(sessionDirectoryMembers.playerId, observed.playerId),
        eq(sessionDirectoryMembers.updatedAt, observed.updatedAt),
        eq(sessionDirectoryMembers.joinedAt, observed.joinedAt),
        isNull(sessionDirectoryMembers.leftAt),
        ...(record
          ? [
              sql`exists (select 1 from ${sessionDirectory} where ${sessionDirectory.sessionId} = ${record.id} and ${sessionDirectory.version} <= ${record.version})`,
            ]
          : []),
      ),
    )
  return true
}

export async function projectSessionRecord(db: Database, record: SessionRecord): Promise<void> {
  await runDirectoryProjectionTransaction(db, tx => projectSessionRecordTransaction(tx, record))
}

async function projectSessionRecordTransaction(db: Database, record: SessionRecord): Promise<void> {
  const liveMemberIds = isLiveMembershipPhase(record.phase)
    ? record.roster.participants.map(member => member.playerId)
    : []
  const now = record.closedAt ?? Math.max(record.updatedAt, record.lastActivityAt, 1)

  const directoryQuery = db
    .insert(sessionDirectory)
    .values({
      sessionId: record.id,
      phase: record.phase,
      mode: record.mode,
      guildId: record.guildId,
      channelId: record.projectionState.channelId,
      hostId: record.hostId,
      messageId: record.projectionState.messageId,
      matchId: record.matchId,
      steamLobbyLink: record.projectionState.steamLobbyLink,
      version: record.version,
      rosterJson: JSON.stringify(record.roster),
      configJson: JSON.stringify(record.config),
      createdAt: record.createdAt,
      updatedAt: record.updatedAt,
      lastActivityAt: record.lastActivityAt,
      closedAt: isCurrentSessionPhase(record.phase) ? null : now,
    })
    .onConflictDoUpdate({
      target: sessionDirectory.sessionId,
      set: {
        phase: record.phase,
        mode: record.mode,
        guildId: record.guildId,
        channelId: record.projectionState.channelId,
        hostId: record.hostId,
        messageId: record.projectionState.messageId,
        matchId: record.matchId,
        steamLobbyLink: record.projectionState.steamLobbyLink,
        version: record.version,
        rosterJson: JSON.stringify(record.roster),
        configJson: JSON.stringify(record.config),
        updatedAt: record.updatedAt,
        lastActivityAt: record.lastActivityAt,
        closedAt: isCurrentSessionPhase(record.phase) ? null : now,
      },
      where: sql`excluded.version > ${sessionDirectory.version}`,
    })
    .returning({ version: sessionDirectory.version })

  const client = (db as Database & { $client?: D1Database }).$client
  if (client && typeof client.batch === 'function') {
    // D1 does not support interactive transactions. Its batch is atomic: a failed
    // seat claim must not leave an advanced directory row or earlier player claims.
    // Nothing is read first: the version guards skip older records and the unique index rejects taken seats.
    const query = directoryQuery.toSQL()
    const queries = [client.prepare(query.sql).bind(...query.params)]
    const versionGuard = 'exists (select 1 from session_directory where session_id = ? and version = ?)'
    queries.push(
      client
        .prepare(`update session_directory_members set left_at = ?, updated_at = ?
        where session_id = ? and left_at is null
        ${liveMemberIds.length ? `and player_id not in (${liveMemberIds.map(() => '?').join(',')})` : ''}
        and ${versionGuard}`)
        .bind(now, now, record.id, ...liveMemberIds, record.id, record.version),
    )
    for (const playerId of new Set(liveMemberIds)) {
      queries.push(
        client
          .prepare(`insert into session_directory_members
          (session_id, player_id, role, joined_at, left_at, updated_at)
          select ?, ?, 'participant', ?, null, ? where ${versionGuard}
          on conflict(session_id, player_id) do update set role = 'participant', left_at = null, updated_at = excluded.updated_at
          where session_directory_members.left_at is not null`)
          .bind(record.id, playerId, now, now, record.id, record.version),
      )
    }
    try {
      await client.batch(queries)
    } catch (error) {
      if (!isLiveMembershipUniquenessError(error)) throw error
      await assertNoLiveMembershipConflicts(db, record.id, liveMemberIds)
      throw new SessionAdmissionError('Player already has a live session', liveMemberIds)
    }
    return
  }

  const [currentDirectory] = await db
    .select()
    .from(sessionDirectory)
    .where(eq(sessionDirectory.sessionId, record.id))
    .limit(1)
  if (currentDirectory && record.version < currentDirectory.version) return
  await assertNoLiveMembershipConflicts(db, record.id, liveMemberIds)
  const appliedRows = await directoryQuery

  if (!appliedRows.some(row => row.version === record.version)) return

  await reconcileDirectoryMembers(db, record.id, liveMemberIds, now)
}

async function assertNoLiveMembershipConflicts(
  db: Database,
  sessionId: string,
  liveMemberIds: readonly string[],
): Promise<void> {
  const uniqueLiveMemberIds = [...new Set(liveMemberIds)]
  if (uniqueLiveMemberIds.length === 0) return

  const conflicts = await readLiveMembershipConflicts(db, uniqueLiveMemberIds)

  const externalConflicts = conflicts.filter(row => row.sessionId !== sessionId)
  if (externalConflicts.length === 0) return

  const conflictingPlayerIds = externalConflicts.map(row => row.playerId)
  if (conflictingPlayerIds.length > 0) {
    throw new SessionAdmissionError('Player already has a live session', [...new Set(conflictingPlayerIds)])
  }
}

async function readLiveMembershipConflicts(
  db: Database,
  playerIds: readonly string[],
): Promise<Array<{ playerId: string; sessionId: string }>> {
  return await db
    .select({
      playerId: sessionDirectoryMembers.playerId,
      sessionId: sessionDirectoryMembers.sessionId,
    })
    .from(sessionDirectoryMembers)
    .where(and(inArray(sessionDirectoryMembers.playerId, [...playerIds]), isNull(sessionDirectoryMembers.leftAt)))
}

async function runDirectoryProjectionTransaction<T>(db: Database, operation: (tx: Database) => Promise<T>): Promise<T> {
  const sqlite = (db as Database & { $client?: { exec?: (query: string) => unknown; query?: unknown } }).$client
  if (sqlite && typeof sqlite.exec === 'function' && typeof sqlite.query === 'function') {
    sqlite.exec('BEGIN')
    try {
      const result = await operation(db)
      sqlite.exec('COMMIT')
      return result
    } catch (error) {
      sqlite.exec('ROLLBACK')
      throw error
    }
  }
  return operation(db)
}

function isLiveMembershipPhase(phase: SessionPhase): boolean {
  return phase === 'open' || phase === 'draft'
}

function isCurrentSessionPhase(phase: SessionPhase): boolean {
  return phase === 'open' || phase === 'draft' || phase === 'swap' || phase === 'active'
}

async function reconcileDirectoryMembers(
  db: Database,
  sessionId: string,
  liveMemberIds: readonly string[],
  now: number,
): Promise<void> {
  const uniqueLiveMemberIds = [...new Set(liveMemberIds)]
  const existingLiveRows = await db
    .select({
      playerId: sessionDirectoryMembers.playerId,
    })
    .from(sessionDirectoryMembers)
    .where(and(eq(sessionDirectoryMembers.sessionId, sessionId), isNull(sessionDirectoryMembers.leftAt)))

  const nextLiveMemberIdSet = new Set(uniqueLiveMemberIds)
  const departedPlayerIds = existingLiveRows
    .map(row => row.playerId)
    .filter(playerId => !nextLiveMemberIdSet.has(playerId))
  const existingLiveMemberIdSet = new Set(existingLiveRows.map(row => row.playerId))

  if (departedPlayerIds.length > 0) {
    await db
      .update(sessionDirectoryMembers)
      .set({ leftAt: now, updatedAt: now })
      .where(
        and(
          eq(sessionDirectoryMembers.sessionId, sessionId),
          inArray(sessionDirectoryMembers.playerId, departedPlayerIds),
          isNull(sessionDirectoryMembers.leftAt),
        ),
      )
  }

  for (const playerId of uniqueLiveMemberIds) {
    if (existingLiveMemberIdSet.has(playerId)) continue
    try {
      await db
        .insert(sessionDirectoryMembers)
        .values({
          sessionId,
          playerId,
          role: 'participant',
          joinedAt: now,
          leftAt: null,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [sessionDirectoryMembers.sessionId, sessionDirectoryMembers.playerId],
          set: {
            role: 'participant',
            leftAt: null,
            updatedAt: now,
          },
        })
    } catch (error) {
      if (isLiveMembershipUniquenessError(error)) {
        throw new SessionAdmissionError('Player already has a live session', [playerId])
      }
      throw error
    }
  }
}

function isLiveMembershipUniquenessError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  if (
    message.includes('session_directory_members_live_player_idx') ||
    message.includes('session_directory_members.player_id') ||
    message.includes('UNIQUE constraint failed') ||
    message.includes('constraint failed')
  ) {
    return true
  }

  const cause = error && typeof error === 'object' && 'cause' in error ? (error as { cause?: unknown }).cause : null
  return cause != null && cause !== error && isLiveMembershipUniquenessError(cause)
}
