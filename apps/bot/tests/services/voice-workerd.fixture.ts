/// <reference types="node" />

import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Use the runtime and bundler shipped with pinned Wrangler, rather than Node/Bun fetch semantics.
const require = createRequire(import.meta.url)
const wranglerRequire = createRequire(require.resolve('wrangler'))
const { buildSync } = wranglerRequire('esbuild') as {
  buildSync: (options: Record<string, unknown>) => { outputFiles: { text: string }[] }
}
const { Miniflare } = wranglerRequire('miniflare') as {
  Miniflare: new (options: Record<string, unknown>) => {
    dispatchFetch: (url: string, init?: RequestInit) => Promise<Response>
    dispose: () => Promise<void>
  }
}
const appId = '300000000000000001',
  discordId = '100000000000000001',
  lobbyId = '200000000000000001'
const tokenBody = {
  code: 'synthetic-code',
  codeVerifier: 'a'.repeat(43),
  redirectUri: 'http://127.0.0.1:51234/callback',
}
const tokens = {
  access_token: 'synthetic-access-token',
  refresh_token: 'synthetic-refresh-token',
  token_type: 'Bearer',
  expires_in: 3600,
}
const grant = { application: { id: appId }, user: { id: discordId }, scopes: ['identify', 'sdk.social_layer'] }
const voiceView = {
  sessionId: 'synthetic-match',
  revision: 0,
  phase: 'open',
  venue: { kind: 'disabled' },
  roomKeys: ['all'],
  canManage: true,
  canJoin: false,
  removed: false,
  cleanupPending: false,
  placement: null,
}
const voiceValidation = { error: 'These voice settings changed. Check them again.', code: 'voice_changed' }
const worker = buildSync({
  stdin: {
    resolveDir: resolve(dirname(fileURLToPath(import.meta.url)), '../..'),
    contents: `
      import { Hono } from 'hono';
      import { registerVoiceRoutes } from './src/routes/voice.ts';
      import { createVoiceLobby, addVoiceLobbyMember, removeVoiceLobbyMember, deleteVoiceLobby } from './src/services/discord/lobbies.ts';
      import { voiceResponse } from './src/services/discord/voice-http.ts';
      const app = new Hono();
      app.use('*', async (c, next) => {
        c.set('accountIdentity', {accountId: 'synthetic-account', userId: '${discordId}', discordId: '${discordId}'});
        await next();
      });
      registerVoiceRoutes(app);
      app.get('/runtime/redirect-error', async () => {
        try { await fetch('https://discord.com/api/v10/oauth2/token', {redirect: 'error'}); }
        catch (error) { return Response.json({name: error.name, message: error.message}); }
        return Response.json({accepted: true});
      });
      app.post('/runtime/lobbies/:action', async c => {
        try {
          const action = c.req.param('action');
          if (action === 'create') return Response.json(await createVoiceLobby(c.env.DISCORD_TOKEN, 'synthetic-match', 'all'));
          if (action === 'add') await addVoiceLobbyMember(c.env.DISCORD_TOKEN, '${lobbyId}', '${discordId}');
          else if (action === 'remove') await removeVoiceLobbyMember(c.env.DISCORD_TOKEN, '${lobbyId}', '${discordId}');
          else if (action === 'delete') await deleteVoiceLobby(c.env.DISCORD_TOKEN, '${lobbyId}');
          else throw new Error('Unknown synthetic action');
          return new Response(null, {status: 204});
        } catch (error) { return voiceResponse(error); }
      });
      const env = {
        DISCORD_APPLICATION_ID: '${appId}', DISCORD_CLIENT_SECRET: 'synthetic-client-secret', DISCORD_TOKEN: 'synthetic-bot-token',
        CIVUP_SECRET: 'synthetic-internal-secret',
        DB: {prepare() { return {bind() { return {first: async () => ({player_id: '${discordId}'})}; }}; }},
      };
      export class VoiceSessionFixture {
        async fetch(request) {
          const input = await request.json();
          if (input.action === 'view') return Response.json(${JSON.stringify(voiceView)});
          return Response.json(${JSON.stringify(voiceValidation)}, {
            status: 409, statusText: 'Voice settings changed', headers: {'Retry-After': '3'},
          });
        }
      }
      export default {fetch(request, bindings) {return app.fetch(request, {...env, SessionDO: bindings.SessionDO});}};
    `,
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  write: false,
}).outputFiles[0]!.text

const outbound: { url: string; method: string; headers: Headers; body: string }[] = []
let redirectPath = '',
  redirectStatus = 302
const runtime = new Miniflare({
  cf: false,
  telemetry: { enabled: false },
  workers: [
    {
      config: {
        name: 'bot-voice-fixture',
        compatibilityDate: '2026-08-15',
        manifest: { mainModule: 'worker.js', modules: { 'worker.js': { type: 'esm', contents: worker } } },
        env: { SessionDO: { type: 'durable-object', worker: 'bot-voice-fixture', exportName: 'VoiceSessionFixture' } },
        exports: { VoiceSessionFixture: { type: 'durable-object', storage: 'sqlite' } },
      },
      dev: {
        outboundService: {
          type: 'fetcher',
          handler: async (request: Request) => {
            outbound.push({
              url: request.url,
              method: request.method,
              headers: request.headers,
              body: await request.text(),
            })
            const url = new URL(request.url)
            assert.equal(url.origin, 'https://discord.com', 'Credentials must never reach the redirect destination')
            if (url.pathname === redirectPath) {
              return new Response(redirectStatus === 304 ? null : 'private-provider-detail', {
                status: redirectStatus,
                headers: { 'Location': 'https://redirect.invalid/private', 'X-Provider-Secret': 'private' },
              })
            }
            if (url.pathname === '/api/v10/oauth2/token') return Response.json(tokens)
            if (url.pathname === '/api/v10/oauth2/@me') return Response.json(grant)
            if (request.method === 'POST') return Response.json({ id: lobbyId })
            if (request.method === 'PUT') return Response.json({ id: discordId })
            return new Response(null, { status: 204 })
          },
        },
      },
    },
  ],
})
const call = (path: string, body?: unknown) =>
  runtime.dispatchFetch(`https://app.example${path}`, {
    method: 'POST',
    headers: { 'Authorization': 'Bearer synthetic-account', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })

try {
  // Real DO fetch responses have immutable headers, unlike local Response.json() test doubles.
  for (const [response, status, body] of [
    [await runtime.dispatchFetch('https://app.example/api/sessions/synthetic-match/voice'), 200, voiceView],
    [await call('/api/sessions/synthetic-match/voice/venue', { requestId: 'synthetic-request' }), 409, voiceValidation],
  ] as const) {
    assert.equal(response.status, status, 'Forwarded voice responses must keep their status')
    assert.deepEqual(await response.json(), body)
    assert.equal(response.headers.get('Content-Type'), 'application/json')
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.equal(response.headers.get('Referrer-Policy'), 'no-referrer')
    if (status === 409) {
      assert.equal(response.statusText, 'Voice settings changed')
      assert.equal(response.headers.get('Retry-After'), '3')
    }
  }

  const proof = await runtime.dispatchFetch('https://app.example/runtime/redirect-error')
  const rejected = (await proof.json()) as { name: string; message: string }
  assert.equal(rejected.name, 'TypeError')
  assert.match(rejected.message, /Invalid redirect value/)
  assert.equal(outbound.length, 0, 'Invalid redirect mode fails before sending a request')

  for (const [path, body] of [
    ['/api/discord-sdk/token', tokenBody],
    ['/api/discord-sdk/token/refresh', { refreshToken: 'synthetic-refresh-token' }],
  ] as const) {
    outbound.length = 0
    const response = await call(path, body)
    assert.equal(response.status, 200, 'SDK exchange must work in the actual Workers runtime')
    assert.deepEqual(await response.json(), {
      accountId: 'synthetic-account',
      playerId: discordId,
      discordId,
      applicationId: appId,
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token,
      tokenType: 'Bearer',
      expiresIn: 3600,
      scopes: grant.scopes,
    })
    assert.equal(outbound.length, 2)
    const form = new URLSearchParams(outbound[0]!.body)
    assert.equal(form.get('client_secret'), 'synthetic-client-secret')
    assert.equal(form.get('grant_type'), path.endsWith('/refresh') ? 'refresh_token' : 'authorization_code')
    assert.equal(outbound[0]!.headers.has('Authorization'), false)
    assert.equal(outbound[1]!.headers.get('Authorization'), `Bearer ${tokens.access_token}`)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')

    for (redirectPath of ['/api/v10/oauth2/token', '/api/v10/oauth2/@me']) {
      for (redirectStatus of [300, 301, 302, 303, 304, 305, 307, 308, 399]) {
        outbound.length = 0
        const denied = await call(path, body)
        assert.equal(denied.status, 503)
        assert.deepEqual(await denied.json(), { error: 'Could not update voice right now.', code: 'voice_unavailable' })
        assert.equal(denied.headers.has('Location'), false)
        assert.equal(denied.headers.has('X-Provider-Secret'), false)
        assert.equal(
          outbound.length,
          redirectPath.endsWith('/token') ? 1 : 2,
          'No follow, retry, or grant after redirect',
        )
      }
    }
    redirectPath = ''
  }

  for (const [action, method, path] of [
    ['create', 'POST', '/api/v10/lobbies'],
    ['add', 'PUT', `/api/v10/lobbies/${lobbyId}/members/${discordId}`],
    ['remove', 'DELETE', `/api/v10/lobbies/${lobbyId}/members/${discordId}`],
    ['delete', 'DELETE', `/api/v10/lobbies/${lobbyId}`],
  ]) {
    outbound.length = 0
    const response = await call(`/runtime/lobbies/${action}`)
    assert.equal(response.status, action === 'create' ? 200 : 204)
    assert.equal(outbound.length, 1)
    assert.equal(outbound[0]!.method, method)
    assert.equal(new URL(outbound[0]!.url).pathname, path)
    assert.equal(outbound[0]!.headers.get('Authorization'), 'Bot synthetic-bot-token')
    redirectPath = path!
    for (redirectStatus of [300, 301, 302, 303, 304, 305, 307, 308, 399]) {
      outbound.length = 0
      const denied = await call(`/runtime/lobbies/${action}`)
      assert.equal(denied.status, 409)
      assert.deepEqual(await denied.json(), {
        error: 'Voice setup is still being completed. Try joining again shortly.',
        code: 'voice_pending',
      })
      assert.equal(denied.headers.has('Location'), false)
      assert.equal(denied.headers.has('X-Provider-Secret'), false)
      assert.equal(outbound.length, 1, 'No lobby redirect or automatic retry')
    }
    redirectPath = ''
  }
} finally {
  await runtime.dispose()
}
