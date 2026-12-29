import type { GatewayBotInfo, GatewaySocket } from '../src/services/match-voice/gateway.ts'
import { resolve } from 'node:path'
import { resolveCloudflareTarget } from '../../../config/cloudflare-targets.ts'
import { collectGuildVoiceStates } from '../src/services/match-voice/gateway.ts'

const USAGE =
  'Usage: bun --env-file=<file with DISCORD_TOKEN> apps/bot/scripts/voice-snapshot.ts --target <name> [--targets-file <path>]'

function print(line: string) {
  process.stdout.write(`${line}\n`)
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name)
  return index < 0 ? undefined : process.argv[index + 1]
}

async function discord<T>(token: string, path: string): Promise<T> {
  const response = await fetch(`https://discord.com/api/v10${path}`, { headers: { Authorization: `Bot ${token}` } })
  if (!response.ok) throw new Error(`Discord returned ${response.status} for ${path}`)
  return (await response.json()) as T
}

/** Read-only: one identify, then counts of people in each voice channel. Prints no user ids. */
async function main() {
  const targetName = option('--target')
  if (!targetName) throw new Error(USAGE)
  const targetsFile = option('--targets-file')
  const target = resolveCloudflareTarget(targetName, targetsFile ? { localTargetsFile: resolve(targetsFile) } : {})
  const token = process.env.DISCORD_TOKEN
  if (!token) throw new Error(`DISCORD_TOKEN is missing. ${USAGE}`)
  const guildId = target.discord.guildId

  const started = performance.now()
  const info = await discord<GatewayBotInfo>(token, '/gateway/bot')
  const url = new URL(info.url)
  url.searchParams.set('v', '10')
  url.searchParams.set('encoding', 'json')
  const socket = new WebSocket(url.toString()) as unknown as GatewaySocket
  const result = await collectGuildVoiceStates(socket, token, guildId)
  const totalMs = Math.round(performance.now() - started)

  const channels = await discord<{ id: string; name?: string; type?: number; parent_id?: string | null }[]>(
    token,
    `/guilds/${guildId}/channels`,
  )
  const names = new Map(channels.map(channel => [channel.id, channel.name ?? '(unnamed)']))
  const counts = new Map<string, number>()
  for (const [, channelId] of result.states) {
    const name = names.get(channelId) ?? '(unknown channel)'
    counts.set(name, (counts.get(name) ?? 0) + 1)
  }
  const limit = info.session_start_limit
  print(`Target: ${targetName}`)
  print(
    `Session starts left before this probe: ${limit.remaining} of ${limit.total}, max concurrency ${limit.max_concurrency}`,
  )
  print(`HELLO to server data: ${result.identifyMs} ms; total including the gateway lookup: ${totalMs} ms`)
  print(`People in voice: ${result.states.length}`)
  for (const [name, count] of [...counts].sort((a, b) => a[0].localeCompare(b[0], 'en', { numeric: true })))
    print(`  ${name}: ${count}`)
  const war = channels.filter(channel => channel.type === 2 && /^war \d+$/i.test(channel.name?.trim() ?? ''))
  print(`Voice channels named "War <number>": ${war.length}`)
}

await main()
