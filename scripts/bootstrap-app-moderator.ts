import type { CloudflareD1Statement } from './cloudflare-client.ts'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { resolveCloudflareStorage } from '../config/cloudflare-targets.ts'
import { createCloudflareClient } from './cloudflare-client.ts'

export function bootstrapModeratorStatements(accountId: string, reason: string, at: number): CloudflareD1Statement[] {
  if (!accountId.trim() || accountId.length > 128 || !reason.trim() || reason.length > 1000)
    throw new Error('Choose an account and give a reason of up to 1,000 characters.')
  return [
    {
      sql: `SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM auth_users WHERE role = 'moderator')
      AND EXISTS(SELECT 1 FROM auth_users u JOIN account_players p ON p.account_id = u.id WHERE u.id = ? AND u.role = 'user')
      THEN 1 ELSE json_extract('Bootstrap requires no existing moderator and a linked account', '$') END`,
      params: [accountId],
    },
    { sql: `UPDATE auth_users SET role = 'moderator' WHERE id = ? AND role = 'user'`, params: [accountId] },
    {
      sql: `INSERT INTO app_moderator_audit(id, actor_account_id, target_account_id, old_role, new_role, reason, created_at)
      VALUES (?, 'local-bootstrap', ?, 'user', 'moderator', ?, ?)`,
      params: [crypto.randomUUID(), accountId, reason.trim(), at],
    },
  ]
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const fileIndex = args.indexOf('--config')
  if (
    fileIndex < 0 ||
    !args[fileIndex + 1] ||
    args.some((arg, index) => index !== fileIndex + 1 && arg !== '--config' && arg !== '--execute')
  )
    throw new Error('Usage: bun scripts/bootstrap-app-moderator.ts --config <ignored-local-json> [--execute]')
  const config = JSON.parse(await readFile(resolve(args[fileIndex + 1]!), 'utf8')) as {
    target: string
    targetsFile: string
    location: 'local' | 'remote'
    persistenceDirectory?: string
    accountId: string
    reason: string
  }
  if (
    !config.target ||
    !config.targetsFile ||
    (config.location !== 'local' && config.location !== 'remote') ||
    (config.location === 'local' && !config.persistenceDirectory)
  ) {
    throw new Error(
      'Configure the target, targetsFile, storage location, accountId, reason, and an explicit local persistenceDirectory when using local storage.',
    )
  }
  const selection = resolveCloudflareStorage(config.target, config.location, {
    localTargetsFile: resolve(config.targetsFile),
  })
  const statements = bootstrapModeratorStatements(config.accountId, config.reason, Date.now())
  if (!args.includes('--execute')) {
    process.stdout.write('Would assign the first CivUp moderator. No changes made. Add --execute to apply.\n')
  } else {
    const client = createCloudflareClient(
      { accountId: selection.accountId, databaseId: selection.d1.id },
      config.location === 'local'
        ? { location: 'local', persistenceDirectory: resolve(config.persistenceDirectory!) }
        : { location: 'remote' },
    )
    await client.d1Batch(statements)
    process.stdout.write('First CivUp moderator assigned. Further changes use the moderator API.\n')
  }
}
