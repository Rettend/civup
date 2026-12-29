/// <reference types="node" />

import { execFile } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'vitest'

test('native voice forwards in workerd without following redirects or leaking credentials', async () => {
  // Isolate Miniflare from the DOM environment and browser module conditions used by Activity tests.
  await promisify(execFile)(
    process.execPath,
    [resolve(dirname(fileURLToPath(import.meta.url)), 'voice-proxy-workerd.fixture.ts')],
    {
      timeout: 60_000,
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        NO_COLOR: '1',
      },
    },
  )
}, 65_000)
