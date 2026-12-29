/* eslint-disable no-console */
import { mkdir, open, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, relative, resolve } from 'node:path'
import { resolveCloudflareTarget, resolveCloudflareTargetName } from '../../../config/cloudflare-targets.ts'
import { repositoryRoot } from './local-storage.ts'
import { createMaintenanceClient } from './maintenance-cloudflare.ts'
import { createRankPreviewDatabase, observeDiscordRanks, previewRankRoleUpdates } from './rank-role-preview.ts'

export function rankPreviewOptions(args: string[]) {
  const values = new Map<string, string>()
  let remote = false
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!
    if (arg === '--remote' && !remote) {
      remote = true
      continue
    }
    if (
      !['--target', '--output'].includes(arg) ||
      values.has(arg) ||
      !args[index + 1] ||
      args[index + 1]!.startsWith('--')
    )
      throw new Error('Use --target <name> --remote --output .local/<review>.json. There is no apply mode.')
    values.set(arg, args[++index]!)
  }
  if (!remote || !values.has('--target') || !values.has('--output'))
    throw new Error('Choose an explicit --target, --remote, and a new --output file under .local/.')
  return { target: resolveCloudflareTargetName(values.get('--target')), output: values.get('--output')! }
}

export async function privateRankPreviewOutput(output: string, root = repositoryRoot) {
  const local = resolve(root, '.local')
  const path = resolve(root, output)
  const within = (parent: string, child: string) => {
    const part = relative(parent, child)
    return part !== '' && !part.startsWith('..') && !isAbsolute(part)
  }
  if (!within(local, path)) throw new Error('Keep private rank previews under the ignored .local/ directory.')
  // Reject existing symlinks/junctions leading outside the private directory before any remote reads.
  let parent = dirname(path)
  while (true) {
    try {
      const actual = await realpath(parent)
      const actualRoot = await realpath(root)
      if (
        actual !== actualRoot &&
        actual !== resolve(actualRoot, '.local') &&
        !within(resolve(actualRoot, '.local'), actual)
      )
        throw new Error('The preview output directory points outside .local/.')
      break
    } catch (error) {
      if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
      parent = dirname(parent)
    }
  }
  try {
    await stat(path)
    throw new Error('The preview output already exists. Choose a new review file.')
  } catch (error) {
    if (!(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT')) throw error
  }
  return path
}

if (import.meta.main) {
  try {
    const options = rankPreviewOptions(Bun.argv.slice(2))
    const output = await privateRankPreviewOutput(options.output)
    const target = resolveCloudflareTarget(options.target)
    const token = process.env.DISCORD_TOKEN
    if (!token) throw new Error('Load DISCORD_TOKEN explicitly from the selected target’s private environment file.')
    const { client, provenance } = createMaintenanceClient({ target: options.target }, 'remote')
    const report = await previewRankRoleUpdates({
      db: createRankPreviewDatabase(client),
      guildId: target.discord.guildId,
      observe: () => observeDiscordRanks(target.discord.guildId, token),
    })
    await mkdir(dirname(output), { recursive: true })
    await privateRankPreviewOutput(output)
    const file = await open(output, 'wx', 0o600)
    try {
      await file.writeFile(`${JSON.stringify({ ...report, provenance }, null, 2)}\n`)
    } finally {
      await file.close()
    }
    console.log(`Saved private role review to ${output}. No roles, ratings, queue entries, or KV values were changed.`)
  } catch {
    console.error(
      'Role preview failed. Check the explicit target, credentials, and new private output path. No apply operation is available.',
    )
    process.exitCode = 1
  }
}
