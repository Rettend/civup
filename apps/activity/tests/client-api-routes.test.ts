import { readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { expect, test } from 'vitest'
import worker from '../src/server'

type Route = [method: string, path: string]

const SERVICE = 'https://app.example'
const METHODS = ['GET', 'POST', 'PUT', 'DELETE']
const RUST = resolve('../desktop/src-tauri/src')

function sources(root: string, accept: (name: string) => boolean) {
  return readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map(name => name.replaceAll('\\', '/'))
    .filter(accept)
    .map(name => ({ name, text: readFileSync(join(root, name), 'utf8') }))
}

/** Whether the Activity server passes an account's request on, instead of answering 404 itself. */
async function reachesService([method, path]: Route) {
  const forwarded: string[] = []
  const BOT = {
    async fetch(request: Request) {
      forwarded.push(`${request.method} ${new URL(request.url).pathname}`)
      return Response.json({})
    },
  } as unknown as Fetcher
  await worker.fetch(
    new Request(SERVICE + path, {
      method,
      headers: { Authorization: 'Bearer synthetic' },
      ...(method === 'GET' ? {} : { body: '{}' }),
    }),
    { ACTIVITY_PUBLIC_ORIGIN: SERVICE, DISCORD_CLIENT_ID: 'app', DISCORD_CLIENT_SECRET: 'unused', BOT },
  )
  return forwarded.includes(`${method} ${path}`)
}
async function blocked(routes: Route[]) {
  const checked = await Promise.all(routes.map(async route => ((await reachesService(route)) ? [] : route.join(' '))))
  return [...new Set(checked.flat())]
}

/** Paths whose method or last part is chosen away from the path itself. */
const RUST_ROUTES: Record<string, Route[]> = {
  '/api/games/{}/attempts/{}/report': [['POST', '/api/games/1/attempts/1/report']],
  '/api/sessions/{session}/voice/{}': [
    ['GET', '/api/sessions/1/voice/descriptor'],
    ['POST', '/api/sessions/1/voice/admission'],
  ],
}

function rustRoutes() {
  return sources(RUST, name => name.endsWith('.rs') && !/(?:^|[/_])tests\.rs$/.test(name)).flatMap(({ name, text }) => {
    const code = text.replace(/^#\[cfg\(test\)\]\s+mod \w+ \{[\s\S]*?^\}/gm, '')
    return [...code.matchAll(/(starts_with\(|== )?"(\/api\/[a-z][^"]*)"/g)].flatMap(
      ({ 1: compared, 2: path, index }) => {
        if (compared) return []
        if (RUST_ROUTES[path!]) return RUST_ROUTES[path!]!
        const before = [...code.slice(Math.max(0, index - 160), index).matchAll(/Method::([A-Z]+)/g)].at(-1)
        const method = (before ?? /Method::([A-Z]+)/.exec(code.slice(index, index + 900)))?.[1]
        if (!method) throw new Error(`Add the method for ${path} in ${name} to RUST_ROUTES.`)
        return [[method, path!.replace(/\{\w*\}/g, '1')] satisfies Route]
      },
    )
  })
}

/** The requests the desktop app lets its page make, read from the match in `allowed_api`. */
function pageRoutes() {
  const text = readFileSync(join(RUST, 'transport.rs'), 'utf8')
  const table = /fn allowed_api\([\s\S]*?match \(method, parts\.as_slice\(\)\) \{([\s\S]*?)\n\}/.exec(text)![1]!
  const heads = [...table.matchAll(/\(\s*((?:"[A-Z]+"(?:\s*\|\s*)?)+),/g)]
  return heads.flatMap((head, index) => {
    const arm = table.slice(head.index + head[0].length, heads[index + 1]?.index).split('=>')[0]!
    const methods = head[1]!.match(/[A-Z]+/g)!
    const paths = [...arm.matchAll(/\[([^\]]*)\]/g)].flatMap(({ 1: parts }) =>
      parts!
        .split(',')
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => part.match(/"[^"]+"/g)?.map(value => value.slice(1, -1)) ?? [part === 'm' ? '2v2' : '1'])
        .reduce<string[]>((all, options) => all.flatMap(path => options.map(option => `${path}/${option}`)), ['/api']),
    )
    if (!paths.length) throw new Error(`Could not read the routes for ${head[0]}`)
    return methods.flatMap(method => paths.map(path => [method, path] satisfies Route))
  })
}

/** Reads a string from just after its opening quote. Choices such as `${steam ? 'a' : 'b'}` give every option. */
function readPaths(text: string, start: number) {
  const quote = text[start - 1]!
  let paths = ['']
  for (let at = start; at < text.length && text[at] !== quote && text[at] !== '?'; at++) {
    if (quote !== '`' || !text.startsWith('${', at)) {
      paths = paths.map(path => path + text[at])
      continue
    }
    let depth = 1
    let end = at + 2
    for (; depth && end < text.length; end++) depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0
    const value = text.slice(at + 2, end - 1)
    const choice = /\? '([^']*)' : '([^']*)'$/.exec(value)
    paths = paths.flatMap(path => (choice ? [path + choice[1], path + choice[2]] : [`${path}{}`]))
    at = end - 1
  }
  return paths
}

/** Answered by the Activity server itself, or used only inside Discord without an account. */
const ACTIVITY_ONLY = new Set([
  '/api/token',
  '/api/dev-log',
  '/api/activity/identity',
  '/api/match/{}/civblitz/download-ticket',
])

function clientPaths() {
  const files = sources(resolve('src/client'), name => /\.tsx?$/.test(name) && !name.startsWith('gallery/'))
  return files.flatMap(({ text }) =>
    [...text.matchAll(/(?:const (\w+) = (?:\([^)]*\) => )?)?['"`](?=\/api\/)/g)].flatMap(match => {
      const paths = readPaths(text, match.index + match[0].length)
      // Only `const base = () => '/api/...'` is extended elsewhere in the file.
      const uses = match[1] ? [...text.matchAll(new RegExp(`\\\`\\$\\{${match[1]}(?:\\([^)]*\\))?\\}(?=/)`, 'g'))] : []
      if (!uses.length) return paths
      return uses.flatMap(use => {
        const [ending] = readPaths(text, use.index + 1)
        return paths.map(path => path + ending!.slice('{}'.length))
      })
    }),
  )
}

test('the Activity server passes on every request the desktop app makes', async () => {
  const routes = rustRoutes()
  expect(routes).toContainEqual(['GET', '/api/games/current-capture-context'])
  expect(routes).toContainEqual(['GET', '/api/games/save-requests'])
  expect(routes).toContainEqual(['POST', '/api/games/1/civ-lobby'])
  expect(routes).toContainEqual(['PUT', '/api/uploads/autosaves/1/parts/1'])
  expect(await blocked(routes)).toEqual([])
})

test('the Activity server passes on every request the desktop app lets its page make', async () => {
  const routes = pageRoutes()
  expect(routes).toContainEqual(['POST', '/api/lobby/2v2/repeat-draft'])
  expect(routes).toContainEqual(['GET', '/api/games/1/lobby-context'])
  expect(routes).toContainEqual(['DELETE', '/api/social/friends/requests/1'])
  expect(await blocked(routes)).toEqual([])
})

test('the Activity server knows every path in the client', async () => {
  const paths = [...new Set(clientPaths())].filter(
    path => !path.startsWith('/api/public/') && !path.startsWith('/api/browser/') && !ACTIVITY_ONLY.has(path),
  )
  expect(paths).toContain('/api/games/{}/civ-lobby')
  expect(paths).toContain('/api/sessions/{}/voice/venue')
  const unknown: string[] = []
  for (const path of paths) {
    const routes = METHODS.flatMap(method =>
      ['1', '2v2'].map(value => [method, path.replaceAll('{}', value)] satisfies Route),
    )
    if ((await blocked(routes)).length === routes.length) unknown.push(path)
  }
  expect(unknown).toEqual([])
})

test('a route the Activity server does not pass on is reported', async () => {
  expect(await blocked([['POST', '/api/games/1/not-a-route']])).toEqual(['POST /api/games/1/not-a-route'])
})
