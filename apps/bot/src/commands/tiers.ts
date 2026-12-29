import { Command } from 'discord-hono'
import { rankedPreviewEmbeds } from '../embeds/ranked-preview.ts'
import { getKvStore } from '../services/kv/batch.ts'
import { getRankedRoleConfig } from '../services/ranked/roles.ts'
import { resDeferGeneralCommandResponse } from '../services/response/general.ts'
import { factory } from '../setup.ts'

export const command_tiers = factory.command(new Command('tiers', 'View ranks and rating requirements'), c => {
  const guildId = c.interaction.guild_id
  if (!guildId) return c.res('This command can only be used in a server.')

  return resDeferGeneralCommandResponse(c, async c => ({
    embeds: rankedPreviewEmbeds(await getRankedRoleConfig(getKvStore(c.env), guildId)),
  }))
})
