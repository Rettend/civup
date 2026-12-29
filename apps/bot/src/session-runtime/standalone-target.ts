import type { LobbyState } from '../services/lobby/types.ts'
import type { SessionRecord, SessionRoster } from './session-record.ts'
import type { StandaloneAdmissionInput } from './standalone-admission.ts'
import type { QueueEntry } from '@civup/game'
import { createEmptySlots, DEFAULT_DRAFT_CONFIG, normalizeDraftConfigForMode } from '../services/lobby/normalize.ts'
import { buildOpenSessionRecordFromLobby } from './session-record.ts'
import { buildSessionSummary } from './session-summary.ts'

interface TargetContext {
  read: () => Promise<SessionRecord | null>
  commit: (record: SessionRecord) => Promise<Response | null>
  store: (record: SessionRecord) => Promise<void>
  validateJoin: (record: SessionRecord, actor: StandaloneAdmissionInput['actor']) => Promise<Response | null>
  /** Posts a new open lobby in Discord. Returns where it was posted, or null when it was not. */
  announce?: (lobby: LobbyState, entries: QueueEntry[]) => Promise<{ channelId: string; messageId: string } | null>
  withdraw?: (posted: { channelId: string; messageId: string }) => Promise<void>
  synchronizeRoster: (record: SessionRecord) => Promise<void>
  repair: (
    record: SessionRecord | null,
    observed: { sessionId: string; playerId: string; updatedAt: number; joinedAt: number },
  ) => Promise<boolean>
}

export async function handleStandaloneTarget(request: Request, context: TargetContext): Promise<Response> {
  const body = await request.json<{
    type: 'check' | 'accept' | 'leave' | 'restore' | 'finish' | 'finish-acceptance' | 'reconcile'
    input?: StandaloneAdmissionInput
    operationId?: string
    playerId?: string
    expectedVersion?: number
    observed?: { sessionId: string; playerId: string; updatedAt: number; joinedAt: number }
  }>()
  const record = await context.read()
  if (body.type === 'reconcile') {
    return (await context.repair(record, body.observed!))
      ? Response.json({ ok: true })
      : error('Your lobby changed. Check it before joining another lobby.', 409)
  }
  if (body.type === 'check' || body.type === 'accept') {
    const input = body.input!
    // Acceptance is immutable for this operation, even if a host moved the player
    // or started the draft before the caller received its acknowledgement.
    if (body.type === 'accept' && record?.admissionAcceptances?.[body.operationId!]?.playerId === input.actor.userId) {
      return Response.json({ record, idempotent: true })
    }
    if (input.create) {
      if (record) {
        if (
          record.creationRequest?.actorId !== input.actor.userId ||
          record.creationRequest.fingerprint !== input.create.fingerprint ||
          !record.creationRequest.result
        )
          return error('This lobby request was already used. Include a new request ID.', 409)
        return Response.json({ creationResult: record.creationRequest.result, idempotent: true })
      }
      if (body.type === 'check') return Response.json({ ok: true })
      const now = Date.now()
      const slots = createEmptySlots(input.create.mode)
      slots[0] = input.actor.userId
      const lobby: LobbyState = {
        id: input.sessionId,
        mode: input.create.mode,
        hostId: input.actor.userId,
        guildId: null,
        channelId: null,
        messageId: null,
        status: 'open',
        matchId: null,
        steamLobbyLink: null,
        minRole: null,
        maxRole: null,
        slots,
        memberPlayerIds: [input.actor.userId],
        lastArrange: null,
        lastActivityAt: now,
        draftConfig: normalizeDraftConfigForMode(
          input.create.mode,
          { ...DEFAULT_DRAFT_CONFIG, gameSettings: input.create.gameSettings, closed: input.create.closed === true },
          slots.length,
        ),
        createdAt: now,
        updatedAt: now,
        revision: 1,
      }
      const hostEntry: QueueEntry = {
        playerId: input.actor.userId,
        displayName: input.actor.displayName ?? input.actor.userId,
        avatarUrl: input.actor.avatarUrl,
        joinedAt: now,
      }
      const posted = (await context.announce?.(lobby, [hostEntry])) ?? null
      if (posted) {
        lobby.channelId = posted.channelId
        lobby.messageId = posted.messageId
      }
      const next = buildOpenSessionRecordFromLobby(lobby, [
        {
          playerId: input.actor.userId,
          displayName: input.actor.displayName ?? input.actor.userId,
          avatarUrl: input.actor.avatarUrl,
          joinedAt: now,
        },
      ])
      next.creationRequest = {
        actorId: input.actor.userId,
        fingerprint: input.create.fingerprint,
        result: structuredClone(buildSessionSummary(next)),
      }
      const failure = await context.commit(next)
      // A conflict saved nothing. Other failures may still be repaired with this message.
      if (failure?.status === 409 && posted) await context.withdraw?.(posted)
      return failure ?? Response.json({ creationResult: next.creationRequest.result, idempotent: false })
    }
    if (!record) return error('Lobby not found.', 404)
    if (record.phase === 'cancelled') return error('This lobby was cancelled. Join another lobby.', 409)
    if (record.phase === 'reported') return error('This match has ended. Join another lobby.', 409)
    if (record.phase !== 'open') return error('The draft already started. You cannot join this lobby.', 409)
    const member = record.roster.participants.some(p => p.playerId === input.actor.userId)
    const currentSlot = record.roster.slots.indexOf(input.actor.userId)
    const targetSlot = input.targetSlot ?? (currentSlot >= 0 ? currentSlot : record.roster.slots.indexOf(null))
    if (targetSlot === -1) return error('This lobby is full.', 409)
    if (!Number.isInteger(targetSlot) || targetSlot < 0 || targetSlot >= record.roster.slots.length)
      return error('Choose a valid seat.', 400)
    if (record.roster.slots[targetSlot] === input.actor.userId) {
      if (body.type === 'accept') {
        const accepted = {
          ...record,
          admissionAcceptances: {
            ...record.admissionAcceptances,
            [body.operationId!]: { playerId: input.actor.userId },
          },
        }
        await context.store(accepted)
        return Response.json({ record: accepted, idempotent: true })
      }
      return Response.json({ record, idempotent: true })
    }
    if (record.roster.slots[targetSlot] != null) return error('Choose an empty seat.', 409)
    const eligibility = await context.validateJoin(record, input.actor)
    if (eligibility) return eligibility
    if (body.type === 'check') return Response.json({ ok: true })
    const slots = record.roster.slots.map(id => (id === input.actor.userId ? null : id))
    slots[targetSlot] = input.actor.userId
    const participants = member
      ? record.roster.participants
      : [
          ...record.roster.participants,
          {
            playerId: input.actor.userId,
            displayName: input.actor.displayName ?? input.actor.userId,
            avatarUrl: input.actor.avatarUrl,
            joinedAt: Date.now(),
            slotIndex: targetSlot,
          },
        ]
    const next = changeRoster(record, { slots, participants })
    next.admissionAcceptances = {
      ...record.admissionAcceptances,
      [body.operationId!]: { playerId: input.actor.userId },
    }
    return (await context.commit(next)) ?? Response.json({ record: next, idempotent: false })
  }
  if (!record) return error('Lobby not found.', 404)
  const operationId = body.operationId!
  if (body.type === 'finish-acceptance') {
    if (record.admissionAcceptances?.[operationId]) {
      await context.synchronizeRoster(record)
      const admissionAcceptances = { ...record.admissionAcceptances }
      delete admissionAcceptances[operationId]
      await context.store({ ...record, admissionAcceptances })
    }
    return Response.json({ ok: true })
  }
  const receipt = record.admissionTransfers?.[operationId]
  if (body.type === 'finish') {
    if (receipt) {
      await context.synchronizeRoster(record)
      const admissionTransfers = { ...record.admissionTransfers }
      delete admissionTransfers[operationId]
      await context.store({ ...record, admissionTransfers })
    }
    return Response.json({ ok: true })
  }
  if (body.type === 'leave') {
    if (receipt) return Response.json({ ok: true })
    if (record.phase !== 'open' || record.version !== body.expectedVersion)
      return error('Your lobby changed. Check it before joining another lobby.', 409)
    const member = record.roster.participants.find(p => p.playerId === body.playerId)
    if (!member) return error('Your lobby changed. Check it before joining another lobby.', 409)
    const participants = record.roster.participants.filter(p => p.playerId !== body.playerId)
    let next = changeRoster(record, {
      participants,
      slots: record.roster.slots.map(id => (id === body.playerId ? null : id)),
    })
    next.admissionTransfers = {
      ...record.admissionTransfers,
      [operationId]: {
        member,
        hostId: record.hostId,
        removedVersion: next.version,
      },
    }
    if (participants.length === 0) next = { ...next, phase: 'cancelled', closedAt: Date.now(), frozenAt: null }
    else if (record.hostId === body.playerId) next.hostId = participants[0]!.playerId
    return (await context.commit(next)) ?? Response.json({ ok: true })
  }
  if (body.type === 'restore') {
    if (!receipt) return Response.json({ restored: true })
    if (record.roster.participants.some(p => p.playerId === receipt.member.playerId))
      return Response.json({ restored: true })
    const ownCancellation = record.phase === 'cancelled' && record.version === receipt.removedVersion
    if (record.phase !== 'open' && !ownCancellation) return Response.json({ restored: false })
    const slots = [...record.roster.slots]
    const originalSlot = receipt.member.slotIndex
    const slot = originalSlot == null ? -1 : slots[originalSlot] === null ? originalSlot : slots.indexOf(null)
    if (slot >= 0) slots[slot] = receipt.member.playerId
    const reopened = { ...record, phase: 'open', matchId: null, closedAt: null } as SessionRecord
    const next = changeRoster(reopened, { slots, participants: [...record.roster.participants, receipt.member] })
    if (ownCancellation) next.hostId = receipt.hostId
    const failure = await context.commit(next)
    // A concurrent admission wins. Never release its row to restore an older lobby.
    if (failure?.status === 409) return Response.json({ restored: false })
    return failure ?? Response.json({ restored: true })
  }
  return error('Send a valid lobby request.', 400)
}

function changeRoster(record: SessionRecord, roster: SessionRoster): SessionRecord {
  const now = Date.now()
  return {
    ...record,
    version: record.version + 1,
    updatedAt: now,
    lastActivityAt: now,
    lastArrange: null,
    roster: {
      ...roster,
      participants: roster.participants.map(member => ({
        ...member,
        slotIndex: roster.slots.includes(member.playerId) ? roster.slots.indexOf(member.playerId) : null,
      })),
    },
  }
}

function error(message: string, status: number): Response {
  return Response.json({ error: message }, { status })
}
