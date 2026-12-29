import { test } from 'bun:test'
import { execFile } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

test('voice routes preserve DO responses and reject credential-bearing redirects in Workers', async () => {
  await promisify(execFile)('node', [resolve(dirname(fileURLToPath(import.meta.url)), 'voice-workerd.fixture.ts')], {
    timeout: 60_000,
    env: {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      NO_COLOR: '1',
    },
  })
}, 65_000)
