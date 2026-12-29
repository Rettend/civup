import type { lobbyComponents } from '../../embeds/match.ts'
import type { LobbyState } from '../../services/lobby/index.ts'
import type { createDb } from '@civup/db'
import type { GameMode, QueueEntry } from '@civup/game'
import type { Embed } from 'discord-hono'
import { Option } from 'discord-hono'
import { and, eq, notExists, sql } from 'drizzle-orm'
import { createDb as createCivupDb, heldMatchReports, matches, matchParticipants } from '@civup/db'
import { formatModeLabel, isTeamMode } from '@civup/game'
import * as m from '@civup/i18n/messages'
import { getKvStore } from '../../services/kv/batch.ts'
import {
  filterQueueEntriesForLobby,
  isSessionVersionStaleError,
  leaveOpenLobbyForLobbyJoin,
  mapLobbySlotsToEntries,
  normalizeLobbySlots,
  restoreOpenLobbyTransferSource,
  sameLobbySlots,
  setLobbyRoster,
} from '../../services/lobby/index.ts'
import { syncLobbyDerivedState } from '../../services/lobby/live-snapshot.ts'
import { getLobbyRankGateError } from '../../services/lobby/rank-gate.ts'
import { buildOpenLobbyRenderPayload } from '../../services/lobby/render.ts'
import { getStoredGameModeContext } from '../../services/match/draft-data.ts'
import { loadPlayerRankAssignments } from '../../services/ranked/player-ranks.ts'
import { resolveRankGuildId } from '../../services/ranked/rank-source.ts'
import {
  emptyRankedRoleConfig,
  fetchGuildMemberRoleIds,
  getRankedRoleConfig,
  resolveCurrentCompetitiveTierFromRoleIds,
} from '../../services/ranked/roles.ts'
import {
  formatSessionAdmissionError,
  getCurrentSessionLobbyProjectionsForPlayers,
  getOpenSessionLobbyProjectionForPlayer,
  getOpenSessionLobbyProjectionHostedBy,
  getOpenSessionLobbyProjectionsByMode,
  isSessionAdmissionError,
} from '../../services/session/index.ts'
import { buildTournamentReservedSlotLabels, listOpenTournamentSessionIds } from '../../services/tournament/index.ts'
import { getSessionRecord } from '../../session-runtime/session-do-client.ts'
import { buildSessionRosterQueueEntries } from '../../session-runtime/session-record.ts'

export { getIdentity, getIdentityByUserId } from '../identity.ts'

const LOBBY_CHANGED_ERROR = 'Someone else changed the lobby at the same time. Check the lobby and try again.'
const LOBBY_CHANGE_ATTEMPTS = 4

const ALL_FFA_PLACEMENT_KEYS = [
  'second',
  'third',
  'fourth',
  'fifth',
  'sixth',
  'seventh',
  'eighth',
  'ninth',
  'tenth',
  'eleventh',
  'twelfth',
] as const
const FFA_PLACEMENT_LABELS: Record<(typeof ALL_FFA_PLACEMENT_KEYS)[number], string> = {
  second: '2nd place',
  third: '3rd place',
  fourth: '4th place',
  fifth: '5th place',
  sixth: '6th place',
  seventh: '7th place',
  eighth: '8th place',
  ninth: '9th place',
  tenth: '10th place',
  eleventh: '11th place',
  twelfth: '12th place',
}

export const FFA_PLACEMENT_KEYS = ALL_FFA_PLACEMENT_KEYS
export type FfaPlacementKey = (typeof FFA_PLACEMENT_KEYS)[number]

export const LOBBY_STATUS_LABELS = {
  open: 'Public lobby',
  drafting: 'Drafting',
  active: 'Draft Complete',
  completed: 'Result Reported',
  cancelled: 'Draft Cancelled',
  scrubbed: 'Match Scrubbed',
} as const

export interface MatchVar {
  mode?: string
  steam_link?: string
  player?: string
  match_id?: string
  winner?: string
  second?: string
  third?: string
  fourth?: string
  fifth?: string
  sixth?: string
  seventh?: string
  eighth?: string
  ninth?: string
  tenth?: string
  eleventh?: string
  twelfth?: string
}

export interface MatchJoinEntry {
  playerId: string
  displayName: string
  avatarUrl: string
}

export function buildFfaPlacementOptions() {
  return FFA_PLACEMENT_KEYS.map(key => new Option(key, FFA_PLACEMENT_LABELS[key], 'User'))
}

export async function joinLobbyAndMaybeStartMatch(
  c: {
    env: {
      DB?: D1Database
      KV: KVNamespace
      SessionDO?: DurableObjectNamespace
      DISCORD_TOKEN?: string
      CIVUP_SECRET?: string
    }
  },
  mode: GameMode,
  requestedEntries: MatchJoinEntry[],
  options?: {
    preferredLobbyId?: string
    skipMatchmakingRankGate?: boolean
    liveMatchPlayerIds?: ReadonlySet<string>
    includeTournamentLobbies?: boolean
  },
  attempt = 1,
): Promise<
  | {
      stage: 'open'
      lobby: LobbyState
      embeds: [Embed]
      components: ReturnType<typeof lobbyComponents>
    }
  | { error: string }
> {
  if (requestedEntries.length === 0) {
    return { error: 'No players were provided for this join request.' }
  }

  const seenPlayerIds = new Set<string>()
  for (const entry of requestedEntries) {
    if (seenPlayerIds.has(entry.playerId)) {
      return { error: 'Join request contains duplicate players.' }
    }
    seenPlayerIds.add(entry.playerId)
  }

  const kv = getKvStore(c.env)
  if (!c.env.DB) return { error: 'D1 binding is not configured.' }
  const db = createCivupDb(c.env.DB)
  let openLobbies = (await getOpenSessionLobbyProjectionsByMode(db, mode)).filter(
    lobby => lobby.memberPlayerIds.length > 0,
  )
  if (options?.includeTournamentLobbies !== true) {
    const tournamentSessionIds = await listOpenTournamentSessionIds(db)
    openLobbies = openLobbies.filter(lobby => !tournamentSessionIds.has(lobby.id))
  }
  const currentLobbiesByPlayerId = await getCurrentSessionLobbyProjectionsForPlayers(
    db,
    requestedEntries.map(entry => entry.playerId),
  )
  let currentOpenLobby: LobbyState | null = null

  for (const entry of requestedEntries) {
    if (options?.liveMatchPlayerIds?.has(entry.playerId)) {
      return { error: `<@${entry.playerId}> is already in a live match.` }
    }

    const currentLobby = currentLobbiesByPlayerId.get(entry.playerId) ?? null
    if (!currentLobby) continue
    if (currentLobby.status !== 'open') return { error: `<@${entry.playerId}> is already in a live match.` }
    if (currentOpenLobby && currentOpenLobby.id !== currentLobby.id)
      return { error: 'Requested players are already split across different open lobbies.' }
    currentOpenLobby = currentLobby
  }

  const preferredLobbyId = options?.preferredLobbyId ?? (currentOpenLobby?.mode === mode ? currentOpenLobby.id : null)

  const now = Date.now()
  const requestedRosterEntries: QueueEntry[] = requestedEntries.map((entry, index) => ({
    playerId: entry.playerId,
    displayName: entry.displayName,
    avatarUrl: entry.avatarUrl,
    joinedAt: now + index,
  }))

  if (openLobbies.length === 0) {
    return { error: `No open ${formatModeLabel(mode)} lobby. Use \`/match create\` first.` }
  }

  const candidateLobbies = preferredLobbyId ? openLobbies.filter(lobby => lobby.id === preferredLobbyId) : openLobbies
  const rankedRoleConfigByGuildId = new Map<string, Awaited<ReturnType<typeof getRankedRoleConfig>>>()
  const memberRoleIdsByKey = new Map<string, string[]>()

  const candidateResults = await Promise.all(
    candidateLobbies.map(async lobby => {
      const candidateLobbyMemberPlayerIds = lobby.memberPlayerIds
      const candidateRosterEntries = await getOpenLobbyRosterEntries(c.env.SessionDO, lobby)
      const candidateLobbyQueueEntries = filterQueueEntriesForLobby(
        {
          ...lobby,
          memberPlayerIds: candidateLobbyMemberPlayerIds,
        },
        candidateRosterEntries,
      )
      const candidateCurrentSlots = normalizeLobbySlots(mode, lobby.slots, candidateLobbyQueueEntries)
      const candidateLobby = {
        ...lobby,
        memberPlayerIds: candidateLobbyMemberPlayerIds,
        slots: candidateCurrentSlots,
      }

      const gateError = await getRoleGateErrorForLobby(
        c.env.DISCORD_TOKEN,
        db,
        kv,
        candidateLobby,
        requestedEntries,
        rankedRoleConfigByGuildId,
        memberRoleIdsByKey,
        options?.skipMatchmakingRankGate === true,
      )
      if (gateError) {
        return { gateError }
      }

      const placement = placeRequestedEntries(mode, candidateCurrentSlots, requestedEntries)
      if ('error' in placement) return null

      return {
        lobby: candidateLobby,
        queueEntries: candidateLobbyQueueEntries,
        slots: placement.slots,
        score: scoreLobbyCandidate(candidateLobby, candidateCurrentSlots, placement.slots, requestedEntries.length),
      }
    }),
  )

  const scoredCandidates = candidateResults
    .filter(
      (
        candidate,
      ): candidate is { lobby: LobbyState; queueEntries: QueueEntry[]; slots: (string | null)[]; score: string } =>
        candidate != null && 'lobby' in candidate,
    )
    .sort((left, right) => left.score.localeCompare(right.score))

  const chosen = scoredCandidates[0]
  if (!chosen) {
    const gateError = candidateResults.find(
      (result): result is { gateError: string } => result != null && 'gateError' in result,
    )?.gateError
    if (gateError) return { error: gateError }
    return { error: 'No compatible open lobby could fit this join.' }
  }

  let transferSource: { lobby: LobbyState; queueEntries: QueueEntry[] } | null = null
  if (currentOpenLobby && currentOpenLobby.id !== chosen.lobby.id) {
    // Moving without the names would save "Unknown" over the players who stay.
    const sourceRosterEntries = await readOpenLobbyRosterEntries(c.env.SessionDO, currentOpenLobby)
    if (!sourceRosterEntries) return { error: 'Could not join the lobby. Try again shortly.' }
    transferSource = { lobby: currentOpenLobby, queueEntries: sourceRosterEntries }
    const transferResult = await leaveOpenLobbyForLobbyJoin(
      kv,
      c.env.DISCORD_TOKEN,
      currentOpenLobby,
      requestedEntries.map(entry => entry.playerId),
      mode,
      {
        db: c.env.DB ? createCivupDb(c.env.DB) : null,
        sessionNamespace: c.env.SessionDO,
        queueEntries: sourceRosterEntries,
      },
    ).catch(error => {
      if (!isSessionVersionStaleError(error)) throw error
      return null
    })
    // Nothing has moved yet, so check the whole join again on the current lobbies, as the Activity does.
    if (!transferResult) {
      if (attempt >= LOBBY_CHANGE_ATTEMPTS) return { error: LOBBY_CHANGED_ERROR }
      return joinLobbyAndMaybeStartMatch(c, mode, requestedEntries, options, attempt + 1)
    }
    if (!transferResult.ok) {
      return { error: transferResult.error }
    }
  }

  let nextLobby = chosen.lobby
  const nextLobbyQueueEntriesBeforePlacement = filterQueueEntriesForLobby(nextLobby, chosen.queueEntries)
  nextLobby = {
    ...nextLobby,
    slots: normalizeLobbySlots(mode, nextLobby.slots, nextLobbyQueueEntriesBeforePlacement),
  }
  const chosenPlacement = placeRequestedEntries(mode, nextLobby.slots, requestedEntries)
  if ('error' in chosenPlacement) return { error: chosenPlacement.error }
  const nextSlots = chosenPlacement.slots
  const nextMemberPlayerIds = [
    ...new Set([...nextLobby.memberPlayerIds, ...requestedEntries.map(entry => entry.playerId)]),
  ]
  const addedNewPlayers = nextMemberPlayerIds.length !== nextLobby.memberPlayerIds.length

  if (
    nextMemberPlayerIds.length !== nextLobby.memberPlayerIds.length ||
    !sameLobbySlots(nextSlots, nextLobby.slots) ||
    addedNewPlayers
  ) {
    nextLobby = {
      ...nextLobby,
      memberPlayerIds: nextMemberPlayerIds,
      slots: nextSlots,
      lastActivityAt: addedNewPlayers ? now : nextLobby.lastActivityAt,
      updatedAt: now,
      revision: nextLobby.revision + 1,
    }
    try {
      nextLobby =
        (await setLobbyRoster(
          kv,
          nextLobby.id,
          {
            memberPlayerIds: nextMemberPlayerIds,
            slots: nextSlots,
            lastActivityAt: addedNewPlayers ? now : nextLobby.lastActivityAt,
            now,
          },
          chosen.lobby,
          {
            db: c.env.DB ? createCivupDb(c.env.DB) : null,
            sessionNamespace: c.env.SessionDO,
            queueEntries: requestedRosterEntries,
          },
        )) ?? nextLobby
    } catch (error) {
      if (transferSource) {
        const restored = await restoreOpenLobbyTransferSource(
          kv,
          c.env.DISCORD_TOKEN,
          transferSource,
          requestedEntries.map(entry => entry.playerId),
          now,
          { db: c.env.DB ? createCivupDb(c.env.DB) : null, sessionNamespace: c.env.SessionDO },
        )
        if (!restored.ok) return { error: restored.error }
      }
      // The first requested player is the one who asked to join.
      if (isSessionAdmissionError(error))
        return { error: formatSessionAdmissionError(error, requestedEntries[0]!.playerId, id => `<@${id}>`) }
      if (isSessionVersionStaleError(error)) return { error: LOBBY_CHANGED_ERROR }
      throw error
    }
  }

  const finalQueueEntries = await getOpenLobbyRosterEntries(c.env.SessionDO, nextLobby, [
    ...chosen.queueEntries,
    ...requestedRosterEntries,
  ])
  const finalSlots = normalizeLobbySlots(mode, nextLobby.slots, finalQueueEntries)
  await syncLobbyDerivedState(c.env.DB ? createCivupDb(c.env.DB) : null, kv, nextLobby, {
    queueEntries: finalQueueEntries,
    slots: finalSlots,
  })

  const slottedEntries = mapLobbySlotsToEntries(finalSlots, finalQueueEntries)
  const renderPayload = await buildOpenLobbyRenderPayload(kv, nextLobby, slottedEntries, {
    reservedSlotLabels: await buildTournamentReservedSlotLabels(db, nextLobby),
  })
  return {
    stage: 'open',
    lobby: nextLobby,
    embeds: renderPayload.embeds,
    components: renderPayload.components,
  }
}

async function readOpenLobbyRosterEntries(
  namespace: DurableObjectNamespace | null | undefined,
  lobby: LobbyState,
): Promise<QueueEntry[] | null> {
  const record = await getSessionRecord(namespace, lobby.id).catch(error => {
    console.warn('[lobby] could not read the lobby roster', { lobbyId: lobby.id }, error)
    return null
  })
  return record ? buildSessionRosterQueueEntries(record) : null
}

async function getOpenLobbyRosterEntries(
  namespace: DurableObjectNamespace | null | undefined,
  lobby: LobbyState,
  fallbackEntries: QueueEntry[] = [],
): Promise<QueueEntry[]> {
  return (await readOpenLobbyRosterEntries(namespace, lobby)) ?? filterQueueEntriesForLobby(lobby, fallbackEntries)
}

const DRAFT_COMPLETED_AT_SQL = sql<number | null>`json_extract(${matches.draftData}, '$.completedAt')`

export async function resolveReportableMatchIdForPlayer(
  db: ReturnType<typeof createDb>,
  playerId: string,
  requestedMatchId?: string | null,
): Promise<{ matchId: string | null; error: string | null; moreMatches?: string[] }> {
  const matchId = requestedMatchId?.trim() ?? null
  if (matchId) return { matchId, error: null }

  const reportableMatches = await db
    .select({
      id: matches.id,
      gameMode: matches.gameMode,
      draftData: matches.draftData,
      startedAt: DRAFT_COMPLETED_AT_SQL,
    })
    .from(matchParticipants)
    .innerJoin(matches, eq(matchParticipants.matchId, matches.id))
    .where(
      and(
        eq(matchParticipants.playerId, playerId),
        eq(matches.status, 'active'),
        notExists(db.select().from(heldMatchReports).where(eq(heldMatchReports.matchId, matches.id))),
        sql`${DRAFT_COMPLETED_AT_SQL} is not null`,
      ),
    )
    .orderBy(DRAFT_COMPLETED_AT_SQL, matches.id)

  if (reportableMatches.length > 1) {
    const listed = reportableMatches.map(match =>
      m.bot_match_report_list_entry({
        mode: getStoredGameModeContext(match.gameMode, match.draftData)?.label ?? formatModeLabel(match.gameMode),
        timestamp: Math.floor(Number(match.startedAt) / 1000),
        matchId: match.id,
      }),
    )
    const first = m.bot_match_report_choose_match({ count: listed.length, matches: formatList(listed) })
    if (first.length <= 4096) return { matchId: null, error: first }

    // Keep each follow-up below Discord's embed description limit.
    const pages = ['']
    for (const entry of listed) {
      const current = pages.at(-1)!
      if (current.length + entry.length + 1 > 3900) pages.push(entry)
      else pages[pages.length - 1] = current ? `${current}\n${entry}` : entry
    }
    return {
      matchId: null,
      error: m.bot_match_report_choose_match_long({ count: listed.length, matches: pages[0]! }),
      moreMatches: pages.slice(1),
    }
  }

  if (reportableMatches.length === 0) {
    return {
      matchId: null,
      error: m.bot_match_report_no_match(),
    }
  }

  return { matchId: reportableMatches[0]!.id, error: null }
}

function formatList(items: string[]): string {
  if (items.length <= 1) return items.join('')
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`
}

export async function preflightMatchCreateSessionState(
  db: ReturnType<typeof createDb>,
  playerId: string,
): Promise<
  | { kind: 'continue' }
  | { kind: 'reuse-hosted-open-lobby'; lobby: LobbyState }
  | { kind: 'block-open-lobby'; lobby: LobbyState }
> {
  const [hostedOpenLobby, currentOpenLobby] = await Promise.all([
    getOpenSessionLobbyProjectionHostedBy(db, playerId),
    getOpenSessionLobbyProjectionForPlayer(db, playerId),
  ])
  if (hostedOpenLobby?.status === 'open') return { kind: 'reuse-hosted-open-lobby', lobby: hostedOpenLobby }
  if (!currentOpenLobby) return { kind: 'continue' }
  return {
    kind: currentOpenLobby.hostId === playerId ? 'reuse-hosted-open-lobby' : 'block-open-lobby',
    lobby: currentOpenLobby,
  }
}

async function getRoleGateErrorForLobby(
  token: string | undefined,
  db: ReturnType<typeof createDb>,
  kv: KVNamespace,
  lobby: LobbyState,
  requestedEntries: MatchJoinEntry[],
  rankedRoleConfigByGuildId: Map<string, Awaited<ReturnType<typeof getRankedRoleConfig>>>,
  memberRoleIdsByKey: Map<string, string[]>,
  skipMatchmakingRankGate: boolean,
): Promise<string | null> {
  if (skipMatchmakingRankGate) return null
  if (!lobby.minRole && !lobby.maxRole) return null
  if (!lobby.guildId) {
    // Lobbies made in the app use the shared ladder, not the clicking member's Discord roles.
    const rankGuildId = await resolveRankGuildId(db, kv, null)
    const config = rankGuildId ? await getRankedRoleConfig(kv, rankGuildId) : emptyRankedRoleConfig()
    const joiningIds = requestedEntries
      .map(entry => entry.playerId)
      .filter(playerId => !lobby.memberPlayerIds.includes(playerId))
    const assignments = await loadPlayerRankAssignments(db, kv, null, joiningIds)
    for (const playerId of joiningIds) {
      const assignment = assignments.byPlayerId[playerId]
      const tier = assignment && !assignment.unranked ? assignment.tier : null
      const error = getLobbyRankGateError(lobby, config, tier)
      if (error) return error
    }
    return null
  }
  if (!token) return 'The bot cannot check rank limits right now. Ask a server admin to check its settings.'

  let config = rankedRoleConfigByGuildId.get(lobby.guildId)
  if (!config) {
    config = await getRankedRoleConfig(kv, lobby.guildId)
    rankedRoleConfigByGuildId.set(lobby.guildId, config)
  }

  for (const entry of requestedEntries) {
    if (lobby.memberPlayerIds.includes(entry.playerId)) continue

    const memberKey = `${lobby.guildId}:${entry.playerId}`
    let roleIds = memberRoleIdsByKey.get(memberKey)
    if (!roleIds) {
      roleIds = await fetchGuildMemberRoleIds(token, lobby.guildId, entry.playerId)
      memberRoleIdsByKey.set(memberKey, roleIds)
    }

    const currentTier = resolveCurrentCompetitiveTierFromRoleIds(roleIds, config)
    const error = getLobbyRankGateError(lobby, config, currentTier)
    if (error) return error
  }

  return null
}

export function collectFfaPlacementUserIds(vars: Record<string, any>): string[] {
  const ordered: string[] = []
  if (vars.winner) ordered.push(vars.winner)
  for (const key of FFA_PLACEMENT_KEYS) {
    const userId = vars[key as FfaPlacementKey]
    if (!userId) continue
    ordered.push(userId)
  }
  return ordered
}

function placeRequestedEntries(
  mode: GameMode,
  slots: (string | null)[],
  requestedEntries: MatchJoinEntry[],
): { slots: (string | null)[] } | { error: string } {
  const nextSlots = [...slots]
  const requestedPlayerIds = requestedEntries.map(entry => entry.playerId)
  const unslottedPlayerIds = requestedPlayerIds.filter(playerId => !nextSlots.includes(playerId))

  if (unslottedPlayerIds.length === 0) return { slots: nextSlots }

  if (!isTeamMode(mode)) {
    for (const playerId of unslottedPlayerIds) {
      const emptySlot = nextSlots.findIndex(slot => slot == null)
      if (emptySlot < 0) break
      nextSlots[emptySlot] = playerId
    }
    return { slots: nextSlots }
  }

  for (const playerId of unslottedPlayerIds) {
    const emptySlot = nextSlots.findIndex(slot => slot == null)
    if (emptySlot < 0) break
    nextSlots[emptySlot] = playerId
  }

  return { slots: nextSlots }
}

function scoreLobbyCandidate(
  lobby: LobbyState,
  currentSlots: (string | null)[],
  nextSlots: (string | null)[],
  joinedCount: number,
): string {
  const filledBefore = currentSlots.filter(slot => slot != null).length
  const filledAfter = nextSlots.filter(slot => slot != null).length
  const completionAfter = lobby.slots.length - filledAfter
  const fillGain = filledAfter - filledBefore
  const gapPenalty = countOpenGapPenalty(nextSlots)

  return [
    padNumber(completionAfter, 2),
    padNumber(-fillGain, 2),
    padNumber(gapPenalty, 2),
    padNumber(-joinedCount, 2),
    padNumber(lobby.createdAt, 14),
    lobby.id,
  ].join(':')
}

function countOpenGapPenalty(slots: (string | null)[]): number {
  let penalty = 0
  for (let index = 0; index < slots.length - 1; index++) {
    if (slots[index] == null && slots[index + 1] != null) penalty += 1
  }
  return penalty
}

function padNumber(value: number, width: number): string {
  const offset = 10 ** Math.max(width - 1, 1)
  return String(value + offset).padStart(width, '0')
}
