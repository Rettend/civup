import type { LobbyState } from './types.ts'
import type { Database } from '@civup/db'
import type { QueueEntry } from '@civup/game'
import { formatModeLabel } from '@civup/game'
import { lobbyComponents, lobbyOpenEmbed } from '../../embeds/match.ts'
import { resolveRankGuildId } from '../ranked/rank-source.ts'
import { getConfiguredRankedRoleId, getRankedRoleConfig } from '../ranked/roles.ts'
import { isRankedAgreement } from '../season/policy.ts'

export async function buildOpenLobbyRenderPayload(
  kv: KVNamespace,
  lobby: LobbyState,
  entries: (QueueEntry | null)[],
  options: { reservedSlotLabels?: (string | null)[]; db?: Database | null } = {},
): Promise<{ embeds: [ReturnType<typeof lobbyOpenEmbed>]; components: ReturnType<typeof lobbyComponents> }> {
  const { minRoleId, maxRoleId } = await resolveLobbyRankRoleIds(kv, lobby, options.db)

  return {
    embeds: [
      lobbyOpenEmbed(
        lobby.mode,
        entries,
        lobby.slots.length,
        minRoleId,
        maxRoleId,
        lobby.draftConfig.leaderDataVersion,
        lobby.draftConfig.redDeath,
        {
          civBlitz: lobby.draftConfig.civBlitz,
          closed: lobby.draftConfig.closed === true,
          unranked: !isRankedAgreement(lobby.draftConfig.gameSettings),
          reservedSlotLabels: options.reservedSlotLabels,
        },
      ),
    ],
    components: lobbyComponents(lobby.mode, lobby.id),
  }
}

export function buildCancelledOpenLobbyRenderPayload(lobby: LobbyState, description?: string) {
  const { mode, draftConfig } = lobby
  return {
    embeds: [
      {
        title: `LOBBY CANCELLED  -  ${formatModeLabel(mode, mode, { redDeath: draftConfig.redDeath, civBlitz: draftConfig.civBlitz })}`,
        description,
        color: 0x6b7280,
      },
    ],
    components: [],
  }
}

async function resolveLobbyRankRoleIds(
  kv: KVNamespace,
  lobby: LobbyState,
  db: Database | null | undefined,
): Promise<{ minRoleId: string | null; maxRoleId: string | null }> {
  if (!lobby.minRole && !lobby.maxRole) return { minRoleId: null, maxRoleId: null }
  const guildId = await resolveRankGuildId(db, kv, lobby.guildId)
  if (!guildId) return { minRoleId: null, maxRoleId: null }

  const config = await getRankedRoleConfig(kv, guildId)
  return {
    minRoleId: lobby.minRole ? getConfiguredRankedRoleId(config, lobby.minRole) : null,
    maxRoleId: lobby.maxRole ? getConfiguredRankedRoleId(config, lobby.maxRole) : null,
  }
}
