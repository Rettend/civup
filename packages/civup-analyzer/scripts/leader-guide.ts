import type { CivggGame } from '../src/leader-guide/index.ts'
import { join } from 'node:path'
import { gameDataDirectory, gameDataFiles } from '../../../config/game-data.ts'
import { buildLeaderGuide } from '../src/leader-guide/index.ts'

const [dir, out = join(gameDataDirectory, gameDataFiles.guide)] = process.argv.slice(2)
if (!dir) throw new Error('Provide the folder of raw replay exports.')
const aliases: Record<string, string> = { LEADER_SUK_VERCINGETORIX_DLC: 'LEADER_SUK_VERCINGETORIX' }
const games: CivggGame[] = []
for await (const file of new Bun.Glob('*/game.json').scan(dir)) {
  const game: CivggGame = await Bun.file(join(dir, file)).json()
  for (const seat of game.players) seat.leader_key = aliases[seat.leader_key] ?? seat.leader_key
  games.push(game)
}
const guide = buildLeaderGuide(games)
await Bun.write(out, `${JSON.stringify(guide)}\n`)
process.stdout.write(`${JSON.stringify({ games: games.length, entries: guide.entries.length })}\n`)
