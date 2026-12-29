/**
 * Match voice operator actions on a deployed bot.
 *
 *   bun apps/bot/scripts/match-voice.ts drain --target <name>
 *   bun apps/bot/scripts/match-voice.ts status --target <name>
 *   bun apps/bot/scripts/match-voice.ts resume --target <name>
 *
 * Load the selected bot's secret file first (CIVUP_SECRET). `drain` stops new match voice placements, takes back
 * every permission the bot added on the server's War channels and gives the channels back. Run it, and see zero
 * borrowed grants and holds, before going back to a build without War channel borrowing.
 */
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { adminClient, selectedTarget } from './season-operation-shared.ts'

interface GuildReport {
  guildId: string
  drained: boolean
  borrowedGrants: number
  borrowedHolds: number
  problems: string[]
}

const [action] = process.argv.slice(2)
if (action !== 'drain' && action !== 'resume' && action !== 'status') {
  console.error('Usage: bun apps/bot/scripts/match-voice.ts <drain|status|resume> --target <name>')
  process.exit(1)
}
const targetIndex = process.argv.indexOf('--target')
const target = selectedTarget(targetIndex > 0 ? process.argv[targetIndex + 1] : undefined)
const audit = await mkdtemp(join(tmpdir(), 'civup-match-voice-'))
const result = (await adminClient(target)('/api/activity/admin/match-voice', { action }, join(audit, action))) as {
  guilds: GuildReport[]
}

let clean = true
for (const guild of result.guilds) {
  console.log(
    `Server ${guild.guildId}: ${guild.drained ? 'placements stopped' : 'placements running'}, ` +
      `${guild.borrowedGrants} permission grants and ${guild.borrowedHolds} War channels still held by matches.`,
  )
  for (const problem of guild.problems) console.log(`  ${problem}`)
  if (guild.borrowedGrants || guild.borrowedHolds || guild.problems.length) clean = false
}
if (!result.guilds.length) console.log('No server has match voice set up.')
if (action === 'drain')
  console.log(
    clean
      ? 'Drain complete. It is safe to roll back.'
      : 'Drain not complete. Run it again or check the problems above.',
  )
console.log(`Request and response saved in ${audit}`)
if (action === 'drain' && !clean) process.exit(1)
