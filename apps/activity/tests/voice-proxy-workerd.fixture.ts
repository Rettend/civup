/// <reference types="node" />

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, stripTypeScriptTypes } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Use the runtime shipped with our pinned Wrangler, not Node's more permissive Request implementation.
const require = createRequire(import.meta.url)
const { Miniflare } = createRequire(require.resolve('wrangler'))('miniflare') as {
  Miniflare: new (options: Record<string, unknown>) => {
    dispatchFetch: (url: string, init?: RequestInit) => Promise<Response>
    dispose: () => Promise<void>
  }
}

async function checkNativeVoiceProxy() {
  const proxy = stripTypeScriptTypes(
    readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), '../src/server/account-proxy.ts'), 'utf8'),
  )
  let outboundRequests = 0
  const outboundService = {
    type: 'fetcher',
    handler: () => {
      outboundRequests++
      throw new Error('Unexpected external request')
    },
  }
  const runtime = new Miniflare({
    cf: false,
    telemetry: { enabled: false },
    workers: [
      {
        config: {
          name: 'activity-fixture',
          compatibilityDate: '2026-08-15',
          env: { BOT: { type: 'worker', worker: 'bot-fixture' } },
          manifest: {
            mainModule: 'worker.js',
            modules: {
              'account-proxy.js': { type: 'esm', contents: proxy },
              'worker.js': {
                type: 'esm',
                contents: `
                  import { proxyAccountTransport } from './account-proxy.js';
                  export default { async fetch(request, env) {
                    if (new URL(request.url).pathname === '/runtime/redirect-error') {
                      try { new Request('https://bot.internal', {redirect: 'error'}); }
                      catch (error) { return Response.json({name: error.name, message: error.message}); }
                      return Response.json({accepted: true});
                    }
                    return await proxyAccountTransport(request, env) ?? new Response(null, {status: 404});
                  } };
                `,
              },
            },
          },
        },
        dev: { outboundService },
      },
      {
        config: {
          name: 'bot-fixture',
          compatibilityDate: '2026-08-15',
          manifest: {
            mainModule: 'worker.js',
            modules: {
              'worker.js': {
                type: 'esm',
                contents: `
                  export default { async fetch(request) {
                    if (new URL(request.url).pathname.endsWith('/descriptor'))
                      return new Response('private-provider-body', {status: 302, headers: {Location: 'https://provider.invalid/private'}});
                    return Response.json({method: request.method, headers: Object.fromEntries(request.headers), body: await request.text()},
                      {headers: {'Set-Cookie': 'private=drop', 'X-Provider-Secret': 'drop'}});
                  } };
                `,
              },
            },
          },
        },
        dev: { outboundService },
      },
    ],
  })
  try {
    const proof = await runtime.dispatchFetch('https://app.example/runtime/redirect-error')
    const rejected = (await proof.json()) as { name: string; message: string }
    assert.equal(rejected.name, 'TypeError')
    assert.match(rejected.message, /Invalid redirect value/)
    for (const [method, path] of [
      ['GET', '/api/discord-sdk/config'],
      ['POST', '/api/discord-sdk/token'],
      ['DELETE', '/api/sessions/match/voice/admission'],
    ]) {
      const response = await runtime.dispatchFetch(`https://app.example${path}`, {
        method,
        headers: {
          'Authorization': 'Bearer synthetic-account',
          'Cookie': 'private=drop',
          'X-CivUp-Internal-Secret': 'drop',
        },
        ...(method === 'GET' ? {} : { body: '{"attemptId":"synthetic-attempt"}' }),
      })
      assert.equal(response.status, 200)
      assert.deepEqual(await response.json(), {
        method,
        headers: {
          'authorization': 'Bearer synthetic-account',
          'content-type': 'application/json',
          'accept': 'application/json',
          ...(method === 'GET' ? {} : { 'content-length': '33' }),
        },
        body: method === 'GET' ? '' : '{"attemptId":"synthetic-attempt"}',
      })
      assert.equal(response.headers.has('Set-Cookie'), false)
      assert.equal(response.headers.has('X-Provider-Secret'), false)
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
    }
    const redirect = await runtime.dispatchFetch('https://app.example/api/sessions/match/voice/descriptor', {
      headers: { Authorization: 'Bearer synthetic-account' },
    })
    assert.equal(redirect.status, 503)
    assert.deepEqual(await redirect.json(), {
      error: 'Could not reach match voice right now.',
      code: 'voice_unavailable',
    })
    assert.equal(redirect.headers.has('Location'), false)
    assert.equal(outboundRequests, 0)
  } finally {
    await runtime.dispose()
  }
}

await checkNativeVoiceProxy()
