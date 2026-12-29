import type { AdminCommandContext, AdminVar } from './types.ts'
import { createDb } from '@civup/db'
import { formatLeaderboardModeLabel, parseLeaderboardMode } from '@civup/game'
import {
  createRankedRoleTierId,
  fetchGuildRoles,
  getConfiguredRankedRoleId,
  getRankedRoleConfig,
  updateRankedRoleConfig,
} from '../../services/ranked/roles.ts'
import { buildResolvedRoleDisplayById, sendTransientEphemeralResponse } from './shared.ts'

export function handleRankedRoles(c: AdminCommandContext) {
  const guildId = c.interaction.guild_id
  if (!guildId) {
    return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
      await sendTransientEphemeralResponse(c, 'This command can only be used in a server.', 'error')
    })
  }

  return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
    const config = await getRankedRoleConfig(c.env.KV, guildId)
    await sendTransientEphemeralResponse(
      c,
      `Current ranked roles:
${formatRankedRoleConfig(config)}`,
      'success',
    )
  })
}

export function handleRankedRolesSet(c: AdminCommandContext) {
  const guildId = c.interaction.guild_id
  if (!guildId) {
    return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
      await sendTransientEphemeralResponse(c, 'This command can only be used in a server.', 'error')
    })
  }

  const roleInputs = getRankedRoleInputs(c.var)
  const resolvedRoleDisplayById = buildResolvedRoleDisplayById(c.interaction.data)

  return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
    const hasConfigChanges = roleInputs.some(roleId => roleId !== undefined) || c.var.unranked !== undefined
    let roleDisplayById: Map<string, { name: string; color: string | null }> | undefined =
      resolvedRoleDisplayById.size > 0 ? resolvedRoleDisplayById : undefined
    if (!roleDisplayById) {
      try {
        const roles = await fetchGuildRoles(c.env.DISCORD_TOKEN, guildId)
        roleDisplayById = new Map(roles.map(role => [role.id, { name: role.name, color: role.color }]))
      } catch (error) {
        console.error('Failed to fetch guild roles while saving ranked role config:', error)
      }
    }

    const currentConfig = await getRankedRoleConfig(c.env.KV, guildId)
    const config = hasConfigChanges
      ? await updateRankedRoleConfig(
          c.env.KV,
          guildId,
          {
            tierRoleIdsByRank: roleInputs,
            unrankedRoleId: c.var.unranked,
          },
          roleDisplayById,
        )
      : currentConfig

    const actionPrefix = hasConfigChanges ? 'Updated current ranked roles:' : 'Current ranked roles:'
    await sendTransientEphemeralResponse(
      c,
      `${actionPrefix}
${formatRankedRoleConfig(config)}`,
      'success',
    )
  })
}

export function handleRankedRolesUnset(c: AdminCommandContext) {
  const guildId = c.interaction.guild_id
  if (!guildId) {
    return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
      await sendTransientEphemeralResponse(c, 'This command can only be used in a server.', 'error')
    })
  }

  const slot = parseUnsetSlot(c.var.slot)
  if (slot == null) {
    return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
      await sendTransientEphemeralResponse(c, 'Choose a ranked role slot to unset.', 'error')
    })
  }

  return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
    const currentConfig = await getRankedRoleConfig(c.env.KV, guildId)
    const updates = buildUnsetRoleUpdates(currentConfig.tiers.length, slot)
    const config = currentConfig.tiers[slot - 1]?.roleId
      ? await updateRankedRoleConfig(c.env.KV, guildId, {
          tierRoleIdsByRank: updates,
        })
      : currentConfig

    const actionPrefix = currentConfig.tiers[slot - 1]?.roleId
      ? 'Updated current ranked roles:'
      : 'Current ranked roles:'
    await sendTransientEphemeralResponse(
      c,
      `${actionPrefix}
${formatRankedRoleConfig(config)}`,
      'success',
    )
  })
}

export function handleReset(c: AdminCommandContext) {
  const playerId = c.var.player
  const mode = parseLeaderboardMode(c.var.mode)
  if (!playerId || !mode) {
    return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
      await sendTransientEphemeralResponse(c, 'Please provide player and mode.', 'error')
    })
  }

  return c.flags('EPHEMERAL').resDefer(async (c: AdminCommandContext) => {
    const _db = createDb(c.env.DB)
    await sendTransientEphemeralResponse(
      c,
      `<@${playerId}>'s **${formatLeaderboardModeLabel(mode, mode)}** rating has been reset.`,
      'success',
    )
  })
}

function getRankedRoleInputs(vars: AdminVar): Array<string | null | undefined> {
  return [
    vars.role1,
    vars.role2,
    vars.role3,
    vars.role4,
    vars.role5,
    vars.role6,
    vars.role7,
    vars.role8,
    vars.role9,
    vars.role10,
  ]
}

function parseUnsetSlot(value: string | undefined): number | null {
  if (typeof value !== 'string' || value.trim().length === 0) return null
  const slot = Number(value)
  if (!Number.isInteger(slot) || slot < 1 || slot > 10) return null
  return slot
}

function buildUnsetRoleUpdates(length: number, slot: number): Array<string | null | undefined> {
  const updates = Array.from({ length: Math.max(length, slot) }, () => undefined as string | null | undefined)
  updates[slot - 1] = null
  return updates
}

function formatRankedRoleConfig(config: Awaited<ReturnType<typeof getRankedRoleConfig>>): string {
  const lines: string[] = []
  if (config.unrankedRoleId) lines.push(`Unranked: <@&${config.unrankedRoleId}>`)
  for (let index = 0; index < config.tiers.length; index++) {
    const tier = createRankedRoleTierId(index + 1)
    const roleId = getConfiguredRankedRoleId(config, tier)
    if (!roleId) continue
    lines.push(`${index + 1}. <@&${roleId}>`)
  }
  return lines.length > 0 ? lines.join('\n') : 'No ranked roles configured yet.'
}
