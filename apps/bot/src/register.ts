/* eslint-disable no-console */
import process from 'node:process'
import { register } from 'discord-hono'
import { resolveCloudflareTarget } from '../../../config/cloudflare-targets'
import { readTargetSecrets } from '../../../scripts/worker-secrets'
import * as commands from './commands/index.ts'
import { factory } from './setup.ts'

const target = resolveCloudflareTarget(process.env.CIVUP_TARGET, {
  localTargetsFile: process.env.CIVUP_LOCAL_TARGETS_FILE,
})
const DISCORD_TOKEN = readTargetSecrets(
  process.env.CIVUP_TARGET!,
  undefined,
  process.env.CIVUP_SECRET_SOURCE || undefined,
).DISCORD_TOKEN?.trim()
const registration = {
  applicationId: target.discord.applicationId,
  guildId: target.discord.guildId,
}

if (!DISCORD_TOKEN) {
  console.error('Set DISCORD_TOKEN in .local/secrets/<target>.env before registering commands.')
  process.exit(1)
}

const commandsForRegistration = factory.getCommands(Object.values(commands))

console.log(`Registering ${commandsForRegistration.length} commands...`)
for (const cmd of commandsForRegistration) {
  console.log(`  /${(cmd as { name?: string }).name}`)
}

const result = await register(commandsForRegistration, registration.applicationId, DISCORD_TOKEN, registration.guildId)

// discord-hono returns its log text even when Discord rejects registration.
if (result !== '===== ✅ Success =====') process.exitCode = 1
else console.log('Done!')
