// Captures the component gallery with headless Edge. Build it first with `bun run gallery:build`.
// Usage: bun run gallery:shots [names,comma,separated] [1360x874,...]
// Output: .local/ui-shots/<width>x<height>/<name>.png, plus summary.json with page errors.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'
import process from 'node:process'

const root = resolvePath(import.meta.dirname, '../../..')
const site = join(root, '.local/ui-gallery')
const output = join(root, '.local/ui-shots')
const edge =
  process.env.EDGE_PATH ??
  [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
  ].find(existsSync)
const sizes = [
  [1360, 874],
  [1536, 816],
  [1920, 1080],
] as const

interface Shot {
  name: string
  path: string
  /** Grow the window to the full workspace height. */
  full?: boolean
  click?: string
  hover?: string
  scroll?: string
  /** Hide matching elements, for comparing a layout with and without them. */
  hide?: string
  /** Types into a field, as a person would. */
  type?: { selector: string; text: string }
  /** Holds every animation at this many milliseconds from its start, for a frame in the middle of one. */
  pause?: number
}

const shots: Shot[] = [
  { name: 'components', path: '/components', full: true },
  ...['kit', 'pace', 'leader-guide', 'team-comp', 'postgame', 'lobby'].map(surface => ({
    name: `design-${surface}`,
    path: `/design/${surface}`,
    full: true,
  })),
  { name: 'design-keyword-curve', path: '/design/postgame', hover: '.dg-pg-keywords .cu-kw[data-tone="bad"]' },
  { name: 'leader-guide', path: '/leader-guide', full: true },
  { name: 'leader-guide-real', path: '/leader-guide/real', click: '.leader-guide-button' },
  { name: 'home-current', path: '/home/current' },
  { name: 'home-lobbies', path: '/home/lobbies' },
  { name: 'home-new', path: '/home/new' },
  { name: 'home-loading', path: '/home/loading' },
  { name: 'home-signed-out', path: '/home/signed-out' },
  { name: 'profile-overview', path: '/p/p-ana' },
  { name: 'profile-overview-full', path: '/p/p-ana', full: true },
  { name: 'profile-matches', path: '/p/p-ana/matches' },
  { name: 'profile-matches-expanded', path: '/p/p-ana/matches', click: '.cu-match-row-toggle' },
  { name: 'profile-matches-hover', path: '/p/p-ana/matches', hover: '.cu-match-row .cu-player-link' },
  { name: 'tooltip-build-item', path: '/p/p-ana/matches', hover: '.cu-match-row img.cu-build-slot' },
  { name: 'tooltip-nav-rail', path: '/home/current', hover: '.client-nav-link' },
  { name: 'tooltip-timeline', path: '/postgame', hover: '.cu-tl-ref ~ .cu-tl-item .cu-tl-icon' },
  { name: 'profile-leaders', path: '/p/p-ana/leaders' },
  { name: 'profile-players', path: '/p/p-ana/players' },
  { name: 'profile-new', path: '/p/p-new' },
  { name: 'profile-veteran', path: '/p/p-veteran' },
  { name: 'profile-trophy-add', path: '/p/p-veteran', click: '.cu-trophy-add' },
  { name: 'profile-trophy-remove', path: '/p/p-veteran', click: '.cu-trophy-list .civup-icon-button' },
  { name: 'profile-veteran-leaders', path: '/p/p-veteran/leaders' },
  { name: 'profile-long-names', path: '/p/p-long' },
  { name: 'profile-japanese', path: '/p/p-ja' },
  { name: 'profile-russian', path: '/p/p-ru' },
  { name: 'profile-other-player', path: '/p/p-bob' },
  { name: 'profile-loading', path: '/p/p-ana?state=loading' },
  { name: 'profile-matches-loading', path: '/p/p-ana/matches?state=loading' },
  { name: 'profile-leaders-loading', path: '/p/p-ana/leaders?state=loading' },
  { name: 'profile-error', path: '/p/p-ana?state=error' },
  { name: 'match-4v4', path: '/match/m-4v4' },
  { name: 'match-4v4-full', path: '/match/m-4v4', full: true },
  { name: 'match-4v4-analysis', path: '/match/m-4v4-analysis', full: true },
  { name: 'match-ffa12', path: '/match/m-ffa12', full: true },
  { name: 'match-1v1', path: '/match/m-duel' },
  { name: 'match-changed', path: '/match/m-changed' },
  { name: 'match-menu-open', path: '/match/m-changed', click: 'button[aria-label="Match actions"]' },
  { name: 'match-legacy', path: '/match/m-legacy' },
  { name: 'match-red-death', path: '/match/m-red-death' },
  { name: 'match-long-names', path: '/match/m-long-names' },
  { name: 'match-signed-out-viewer', path: '/match/m-4v4?viewer=none' },
  { name: 'match-loading', path: '/match/m-4v4?state=loading' },
  { name: 'results-1v1-victory', path: '/results/r-duel?motion=full' },
  { name: 'results-4v4-defeat', path: '/results/r-4v4?motion=full', full: true },
  { name: 'results-ffa', path: '/results/r-ffa?motion=full' },
  { name: 'results-analysis', path: '/results/r-analysis?motion=full', full: true },
  { name: 'results-legacy', path: '/results/r-legacy?motion=full' },
  { name: 'results-rp-pending', path: '/results/r-pending?motion=full' },
  { name: 'results-rank-up-mid', path: '/results/r-rank-up?motion=full', pause: 850 },
  { name: 'results-rank-up-final', path: '/results/r-rank-up?motion=full', pause: 3000 },
  { name: 'results-rank-up-reduced', path: '/results/r-rank-up?motion=reduced' },
  { name: 'results-rank-up-dismissed', path: '/results/r-rank-up?motion=full', click: '.cu-rankup' },
  { name: 'leaders', path: '/leaders' },
  { name: 'leaders-loading', path: '/leaders?state=loading' },
  { name: 'leader-details', path: '/leaders/played', full: true },
  { name: 'leader-details-beta', path: '/leaders/played?version=beta' },
  { name: 'leader-details-loading', path: '/leaders/played?state=loading', full: true },
  { name: 'leader-details-error', path: '/leaders/played?state=error' },
  { name: 'leader-details-duo', path: '/leaders/played?scope=duo', full: true },
  { name: 'leader-abilities', path: '/leaders?view=abilities' },
  { name: 'players', path: '/players' },
  { name: 'pace', path: '/pace', click: '[data-metric="science"] .pace-row-button' },
  { name: 'habits', path: '/habits' },
  { name: 'habits-goals', path: '/habits/goals' },
  { name: 'habits-few', path: '/habits/few' },
  { name: 'postgame', path: '/postgame', full: true },
  { name: 'postgame-local', path: '/postgame/local', full: true },
  { name: 'postgame-conceded', path: '/postgame/conceded', full: true },
  { name: 'postgame-won-duel', path: '/postgame/won-duel', full: true },
  { name: 'postgame-captures', path: '/postgame/captures', full: true },
  { name: 'postgame-loading', path: '/postgame/loading', full: true },
  { name: 'postgame-duel', path: '/postgame/duel', full: true },
  { name: 'postgame-win-chance', path: '/postgame/win-chance', full: true },
  { name: 'civ-lobby', path: '/civ-lobby' },
  { name: 'civ-lobby-applying', path: '/civ-lobby/applying', click: '.civ-lobby-apply' },
  { name: 'civ-lobby-playing', path: '/civ-lobby/playing' },
  { name: 'civ-lobby-correct', path: '/civ-lobby/correct' },
  { name: 'civ-lobby-swap', path: '/civ-lobby/swap' },
  { name: 'civ-lobby-no-app', path: '/civ-lobby/no-app' },
  { name: 'civ-lobby-checklist', path: '/civ-lobby/checklist' },
  { name: 'civ-lobby-hut-types', path: '/civ-lobby/checklist', hover: '.civ-lobby-huts' },
  { name: 'player-leader', path: '/p/p-ana/leaders/played' },
  { name: 'leaderboard-duel', path: '/leaderboards/duel' },
  { name: 'leaderboard-duel-jump', path: '/leaderboards/duel', click: '.cu-ladder-jump' },
  { name: 'leaderboard-ffa', path: '/leaderboards/ffa' },
  { name: 'leaderboard-squad', path: '/leaderboards/squad' },
  { name: 'leaderboard-legacy', path: '/leaderboards/duel?season=2' },
  { name: 'leaderboard-signed-out', path: '/leaderboards/duel?viewer=none' },
  { name: 'leaderboard-loading', path: '/leaderboards/duel?state=loading' },
  { name: 'leaderboard-not-ready', path: '/leaderboards/duel?state=not-ready' },
  { name: 'leaderboard-empty', path: '/leaderboards/duel?state=empty' },
  { name: 'leaderboard-error', path: '/leaderboards/duel?state=error' },
  { name: 'search-open', path: '/leaderboards/duel', type: { selector: '.client-search input', text: 'se' } },
  { name: 'search-match', path: '/leaderboards/duel', type: { selector: '.client-search input', text: 'Xk2mR9qL4z' } },
  { name: 'search-actions', path: '/leaderboards/duel', type: { selector: '.client-search input', text: '' } },
  { name: 'scale150-home', path: '/home/current?scale=150' },
  { name: 'scale150-profile', path: '/p/p-ana?scale=150' },
  { name: 'scale150-matches', path: '/p/p-ana/matches?scale=150' },
  { name: 'scale150-match', path: '/match/m-4v4?scale=150' },
  ...['idle', 'ready', 'others', 'others-rooms', 'connected', 'connected-muted', 'rooms', 'crowded', 'error'].map(
    state => ({ name: `voice-${state}`, path: `/voice?state=${state}` }),
  ),
  { name: 'voice-member-popover', path: '/voice?state=rooms', click: '.voice-panel .voice-avatar-button' },
  { name: 'lobbies', path: '/shell/lobbies' },
  { name: 'embedded-lobby', path: '/embedded-lobby' },
  { name: 'embedded-lobby-ready', path: '/embedded-lobby?ready' },
  { name: 'embedded-lobby-member', path: '/embedded-lobby?viewer=member&ready' },
  { name: 'embedded-lobby-unranked', path: '/embedded-lobby?unranked' },
  { name: 'embedded-lobby-unranked-member', path: '/embedded-lobby?unranked&viewer=member' },
  ...['complete', 'reported'].map(phase => ({
    name: `embedded-draft-unranked-${phase}`,
    path: `/embedded-draft?phase=${phase}&host&unranked`,
    click: 'button[aria-label="Close leader grid"]',
  })),
  { name: 'embedded-lobby-player-hover', path: '/embedded-lobby', hover: '.draft-setup-seat[data-slot="0"]' },
  { name: 'embedded-draft', path: '/embedded-draft?turn=mine', click: 'button[aria-label="Close leader grid"]' },
  ...['squad', 'duel', 'ffa'].map(roster => ({
    name: `map-vote-ranked-${roster}`,
    path: `/embedded-draft?phase=map-vote&host&ranked&roster=${roster}&motion=reduced`,
  })),
  {
    name: 'map-vote-previews-duo',
    path: '/embedded-draft?phase=map-vote&host&ranked&roster=duo&motion=reduced',
    click: 'button[aria-label="Close map vote"]',
  },
  {
    name: 'map-vote-previews',
    path: '/embedded-draft?phase=map-vote&host&ranked&roster=squad&motion=reduced',
    click: 'button[aria-label="Close map vote"]',
  },
  { name: 'map-vote-reveal', path: '/embedded-draft?phase=map-reveal&host&motion=reduced' },
  ...['ban', 'pick', 'map-vote', 'complete', 'reported', 'cancelled'].map(phase => ({
    name: `embedded-draft-phase-${phase}`,
    path: `/embedded-draft?phase=${phase}&host`,
    click: 'button[aria-label="Close leader grid"]',
  })),
  {
    name: 'completed-draft-guide',
    path: '/scouting/draft/squad?phase=complete',
    click: '.completed-draft-art',
  },
  ...['full', 'reduced'].map(motion => ({
    name: `embedded-draft-confirm-${motion}`,
    path: `/embedded-draft?turn=mine&confirm&motion=${motion}`,
  })),
  { name: 'lobbies-empty', path: '/shell/lobbies?state=empty' },
  { name: 'lobbies-create-menu', path: '/shell/lobbies', click: '.lobbies-create' },
  { name: 'inbox', path: '/shell/inbox', full: true },
  { name: 'mini-states', path: '/shell/mini', full: true },
  { name: 'mini-your-pick', path: '/shell/mini/your-pick' },
  { name: 'mini-collapsed', path: '/shell/mini/collapsed' },
  { name: 'scouting-lobby-squad', path: '/scouting/lobby/squad' },
  { name: 'scouting-lobby-ffa', path: '/scouting/lobby/ffa' },
  { name: 'scouting-lobby-loading', path: '/scouting/lobby/squad?state=loading' },
  { name: 'scouting-lobby-host', path: '/scouting/lobby/squad?host=1' },
  { name: 'lobby-overview', path: '/lobby-overview' },
  { name: 'status-scrapped-area', path: '/status/scrapped?fill=area' },
  ...['scrapped', 'timeout', 'reverted', 'unknown', 'reported', 'error'].map(kind => ({
    name: `status-${kind}`,
    path: `/status/${kind}`,
  })),
  ...['squad', 'ffa'].map(roster => ({
    name: `draft-five-bans-${roster}`,
    path: `/embedded-draft?roster=${roster}&turn=mine&bans=5&motion=reduced`,
    click: 'button[aria-label="Close leader grid"]',
  })),
  ...['squad', 'duel'].map(roster => ({
    name: `draft-visible-six-bans-${roster}`,
    path: `/embedded-draft?roster=${roster}&turn=mine&bans=6&visible&motion=reduced`,
    click: 'button[aria-label="Close leader grid"]',
  })),
  ...['squad', 'ffa'].map(roster => ({
    name: `draft-six-bans-${roster}`,
    path: `/embedded-draft?roster=${roster}&turn=mine&bans=6&motion=reduced`,
    click: 'button[aria-label="Close leader grid"]',
  })),
  ...['squad', 'ffa', 'duel'].flatMap(roster =>
    [3, 4, 5, 6].map(count => ({
      name: `draft-ban-preview-${count}-${roster}`,
      path: `/embedded-draft?roster=${roster}&phase=ban&bans=${count}&motion=reduced`,
      click: 'button[aria-label="Close leader grid"]',
    })),
  ),
  {
    name: 'draft-teammate-hover',
    path: '/embedded-draft?roster=squad&phase=ban&bans=5&hover&motion=reduced',
  },
  {
    name: 'draft-pick-hover',
    path: '/embedded-draft?roster=squad&phase=pick&turn=mine&bans=5&hover&motion=reduced',
    click: 'button[aria-label="Close leader grid"]',
  },
  {
    name: 'draft-ban-turn-grid',
    path: '/embedded-draft?roster=squad&phase=ban&bans=5&motion=reduced',
  },
  {
    name: 'draft-pick-turn-grid',
    path: '/embedded-draft?roster=squad&phase=pick&turn=mine&bans=5&hover&motion=reduced',
  },
  { name: 'scouting-draft-squad', path: '/scouting/draft/squad' },
  { name: 'scouting-draft-loading', path: '/scouting/draft/squad?state=loading' },
  { name: 'scouting-draft-hover', path: '/scouting/draft/squad', hover: '.match-draft-owner .cu-hover-anchor' },
  { name: 'scouting-draft-ffa', path: '/scouting/draft/ffa' },
  { name: 'draft-team-composition-button', path: '/scouting/draft/squad' },
  {
    name: 'draft-team-composition-dialog',
    path: '/scouting/draft/squad',
    click: 'button[aria-label="Team composition"]',
  },
  { name: 'draft-team-composition-ffa', path: '/scouting/draft/ffa', click: 'button[aria-label="Player composition"]' },
  { name: 'draft-team-composition-activity', path: '/scouting/draft/squad?presentation=activity' },
  {
    name: 'draft-team-composition-activity-before',
    path: '/scouting/draft/squad?presentation=activity',
    hide: '.draft-info-trigger',
  },
  { name: 'draft-team-composition-button-before', path: '/scouting/draft/squad', hide: '.draft-info-trigger' },
  {
    name: 'draft-complete-composition',
    path: '/scouting/draft/squad?phase=complete',
    scroll: '.completed-draft-composition',
  },
  { name: 'draft-turn-full', path: '/scouting/draft/squad?turn=mine&motion=full' },
  { name: 'draft-turn-reduced', path: '/scouting/draft/squad?turn=mine&motion=reduced' },
  ...(['full', 'reduced'] as const).map(motion => ({
    name: `draft-slots-${motion}`,
    path: `/scouting/draft/squad?turn=mine&presentation=activity&motion=${motion}`,
    click: 'button[aria-label="Close leader grid"]',
  })),
  {
    name: 'draft-activity-display-menu',
    path: '/scouting/draft/squad?presentation=activity',
    click: 'button[aria-label="UI Scale"]',
  },
  { name: 'scouting-players-squad', path: '/scouting/players/squad', full: true },
  { name: 'scouting-players-ffa', path: '/scouting/players/ffa', full: true },
  { name: 'settings', path: '/shell/settings' },
  { name: 'mod-check', path: '/shell/mod-check' },
  { name: 'embedded-lobby-mods-seats', path: '/embedded-lobby?mods' },
  { name: 'embedded-lobby-mods', path: '/embedded-lobby?mods', hover: '.cu-modcheck-mark[data-mod-check="problem"]' },
  { name: 'lobby-settings', path: '/shell/lobby-settings', click: '.game-settings-panel .client-actions button' },
  { name: 'actions', path: '/shell/actions', click: '.gallery-actions-row .civup-menu-anchor button' },
]

if (!existsSync(join(site, 'gallery.html'))) throw new Error('Build the gallery first: bun run gallery:build')
if (!edge) throw new Error('Microsoft Edge not found. Set EDGE_PATH.')
const filters = process.argv[2]?.split(',').filter(Boolean)
const selected = filters?.length ? shots.filter(shot => filters.some(filter => shot.name.includes(filter))) : shots
const sizeFilter = process.argv[3]?.split(',')
const availableSizes = [...sizes, [360, 800], [390, 844], [720, 800], [900, 700], [1600, 900]] as const
const selectedSizes = sizeFilter
  ? availableSizes.filter(([width, height]) => sizeFilter.includes(`${width}x${height}`))
  : sizes

const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  async fetch(request) {
    const { pathname } = new URL(request.url)
    if (pathname.startsWith('/api/')) return new Response('Not found', { status: 404 })
    const file = Bun.file(join(site, decodeURIComponent(pathname)))
    if (pathname !== '/' && !pathname.includes('..') && (await file.exists())) return new Response(file)
    return new Response(Bun.file(join(site, 'gallery.html')), { headers: { 'Content-Type': 'text/html' } })
  },
})

const profile = mkdtempSync(join(tmpdir(), 'civup-gallery-edge-'))
const debugPort = 9400 + Math.floor(Math.random() * 400)
const browser = Bun.spawn(
  [
    edge,
    '--headless=new',
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${profile}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--force-device-scale-factor=1',
    'about:blank',
  ],
  { stdout: 'ignore', stderr: 'ignore' },
)

const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>()
const listeners = new Set<(message: any) => void>()
const pageErrors: string[] = []
let serial = 0
let socket: WebSocket | undefined

function send(method: string, params: Record<string, unknown> = {}) {
  return new Promise<any>((resolve, reject) => {
    const id = ++serial
    pending.set(id, { resolve, reject })
    socket!.send(JSON.stringify({ id, method, params }))
  })
}
function waitFor(method: string, timeout = 15_000) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      listeners.delete(listener)
      reject(new Error(`Timed out waiting for ${method}`))
    }, timeout)
    const listener = (message: any) => {
      if (message.method !== method) return
      clearTimeout(timer)
      listeners.delete(listener)
      resolve()
    }
    listeners.add(listener)
  })
}
async function evaluate<T>(expression: string): Promise<T> {
  const response = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
  if (response.exceptionDetails) throw new Error(`Evaluation failed: ${response.exceptionDetails.text}`)
  return response.result?.value as T
}
const settle = (ms: number) => evaluate(`document.fonts.ready.then(() => new Promise(r => setTimeout(r, ${ms})))`)

async function connect() {
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const targets = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then(response =>
        response.json(),
      )) as any[]
      const page = targets.find(target => target.type === 'page')
      if (page?.webSocketDebuggerUrl) return page.webSocketDebuggerUrl as string
    } catch {}
    await Bun.sleep(200)
  }
  throw new Error('Edge did not open a debugging port')
}

const summary: Record<string, unknown>[] = []
try {
  socket = new WebSocket(await connect())
  socket.addEventListener('message', event => {
    const message = JSON.parse(String(event.data))
    if (message.method === 'Runtime.exceptionThrown')
      pageErrors.push(message.params.exceptionDetails?.exception?.description ?? message.params.exceptionDetails?.text)
    if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error')
      pageErrors.push(message.params.args.map((arg: any) => arg.value ?? arg.description ?? '').join(' '))
    for (const listener of listeners) listener(message)
    const task = pending.get(message.id)
    if (!task) return
    pending.delete(message.id)
    if (message.error) task.reject(new Error(message.error.message))
    else task.resolve(message.result)
  })
  await new Promise<void>((resolve, reject) => {
    socket!.addEventListener('open', () => resolve())
    socket!.addEventListener('error', () => reject(new Error('Debugging connection failed')))
  })
  await send('Page.enable')
  await send('Runtime.enable')

  for (const [width, height] of selectedSizes) {
    const directory = join(output, `${width}x${height}`)
    mkdirSync(directory, { recursive: true })
    for (const shot of selected) {
      pageErrors.length = 0
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
      const loaded = waitFor('Page.loadEventFired')
      await send('Page.navigate', { url: `http://127.0.0.1:${server.port}${shot.path}` })
      await loaded
      await settle(900)
      if (shot.pause != null) {
        await evaluate(`document.getAnimations().forEach(animation => {
          animation.pause()
          animation.currentTime = ${shot.pause}
        })`)
        await settle(100)
      }
      if (shot.hide) {
        await evaluate(
          `document.querySelectorAll(${JSON.stringify(shot.hide)}).forEach(element => { element.style.display = 'none' })`,
        )
        await settle(100)
      }
      if (shot.scroll) {
        await evaluate(`document.querySelector(${JSON.stringify(shot.scroll)})?.scrollIntoView({ block: 'start' })`)
        await settle(300)
      }
      if (shot.click) {
        await evaluate(`document.querySelector(${JSON.stringify(shot.click)})?.click()`)
        await settle(400)
      }
      if (shot.type) {
        await evaluate(`(() => {
          const field = document.querySelector(${JSON.stringify(shot.type.selector)})
          if (!field) return
          field.focus()
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, ${JSON.stringify(shot.type.text)})
          field.dispatchEvent(new Event('input', { bubbles: true }))
        })()`)
        await settle(700)
      }
      if (shot.hover) {
        const point = await evaluate<{ x: number; y: number } | null>(`(() => {
          const element = document.querySelector(${JSON.stringify(shot.hover)})
          if (!element) return null
          const box = element.getBoundingClientRect()
          const zoom = Number(getComputedStyle(document.body).zoom) || 1
          return { x: (box.x + box.width / 2) * zoom, y: (box.y + box.height / 2) * zoom }
        })()`)
        if (point) {
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y })
          // Tooltips and hover cards open after a short hover delay.
          await settle(900)
        }
      }
      if (shot.full) {
        const extra = await evaluate<number>(`(() => {
          const workspace = document.querySelector('.client-workspace')
          const zoom = Number(getComputedStyle(document.body).zoom) || 1
          return workspace ? Math.ceil((workspace.scrollHeight - workspace.clientHeight) * zoom) : 0
        })()`)
        if (extra > 0) {
          await send('Emulation.setDeviceMetricsOverride', {
            width,
            height: height + extra,
            deviceScaleFactor: 1,
            mobile: false,
          })
          await settle(400)
        }
      }
      const facts = await evaluate<Record<string, unknown>>(`(() => ({
        horizontalOverflow: document.documentElement.scrollWidth > innerWidth,
        workspaceOverflowX: (() => { const w = document.querySelector('.client-workspace'); return w ? w.scrollWidth > w.clientWidth : false })(),
        renderError: document.body.innerText.includes('Could not load this page.'),
        unlinkedNames: [...document.querySelectorAll('.cu-player-name')].filter(e => !e.closest('a')).length,
        unlinkedPortraits: [...document.querySelectorAll('.cu-portrait')].filter(e => !e.closest('a') && !e.closest('[role=tooltip]')).length,
        // The lobby overview button should sit in the same place on every page that has it.
        overviewButton: (() => {
          const button = document.querySelector('[data-overview-button]')
          if (!button) return null
          const box = button.getBoundingClientRect()
          const zoom = Number(getComputedStyle(document.body).zoom) || 1
          return { top: Math.round(box.top * zoom), right: Math.round(innerWidth - box.right * zoom), width: Math.round(box.width * zoom), height: Math.round(box.height * zoom) }
        })(),
        banPreview: new URLSearchParams(location.search).has('bans') ? (() => {
          const previews = [...document.querySelectorAll('[data-testid="slot-ban-preview"]')]
          const stack = document.querySelector('[data-testid="slot-ban-preview-stack"]')?.getBoundingClientRect()
          const params = new URLSearchParams(location.search)
          const expected = params.get('phase') === 'ban' ? Number(params.get('bans')) : 0
          const boxes = previews.map(image => image.getBoundingClientRect())
          const rows = new Map()
          for (const box of boxes) rows.set(box.top, (rows.get(box.top) ?? 0) + 1)
          const sideInset = expected >= 4 && stack && previews.length
            ? Math.min(...boxes.map(box => Math.min(box.left - stack.left, stack.right - box.right)))
            : undefined
          const hasRoom = sideInset == null || sideInset >= 8
          const fits = hasRoom && previews.length === expected && previews.every((image, index) => {
            const box = boxes[index]
            return stack && image.complete && image.naturalWidth > 0 &&
              box.width >= 16 && box.height >= 16 && box.left >= stack.left && box.top >= stack.top &&
              box.right <= stack.right + 0.1 && box.bottom <= stack.bottom + 0.1
          })
          return { expected, count: previews.length, sideInset, rows: [...rows.values()], width: boxes[0]?.width, height: boxes[0]?.height, fits }
        })() : undefined,
        draftHeader: location.pathname === '/embedded-draft' ? (() => {
          const centerY = element => {
            if (!element) return null
            const box = element.getBoundingClientRect()
            return (box.top + box.bottom) / 2
          }
          const steam = document.querySelector('button[aria-label*="Steam"]')
          const overview = document.querySelector('[data-overview-button]')
          const center = document.querySelector('[data-draft-header-center]')
            ?? document.querySelector('[data-testid="draft-header-desktop-phase-cluster"]')
            ?? [...document.querySelectorAll('header button, header span')].find(element =>
              ['Confirm Result', 'Result reported'].includes(element.textContent.trim()))
          return {
            steamLeft: steam?.getBoundingClientRect().left ?? null,
            steamCenterY: centerY(steam),
            overviewCenterY: centerY(overview),
            contentCenterY: centerY(center),
          }
        })() : null,
        draftPortraits: location.pathname === '/embedded-draft' && new URLSearchParams(location.search).has('confirm')
          ? [...document.querySelectorAll('img.object-cover.absolute.inset-0')].map(image => ({
              name: image.alt,
              loaded: image.complete && image.naturalWidth > 0,
              opacity: Number(getComputedStyle(image).opacity) * Number(getComputedStyle(image.parentElement).opacity),
              filter: getComputedStyle(image.parentElement).filter,
            }))
          : null,
      }))()`)
      const image = await send('Page.captureScreenshot', { format: 'png' })
      writeFileSync(join(directory, `${shot.name}.png`), Buffer.from(image.data, 'base64'))
      // The static server has no API, so the shell's own social and match requests fail with 404.
      const errors = [...new Set(pageErrors)].filter(error => !/ApiError: Not found/.test(error))
      summary.push({ size: `${width}x${height}`, name: shot.name, ...facts, errors: errors.slice(0, 5) })
    }
  }
  writeFileSync(join(output, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  const problems = summary.filter(
    row =>
      (row.errors as string[]).length ||
      row.horizontalOverflow ||
      row.workspaceOverflowX ||
      row.renderError ||
      (row.banPreview as { fits: boolean } | undefined)?.fits === false,
  )
  console.warn(`Captured ${summary.length} screenshots in ${output}`)
  for (const row of problems) console.warn(JSON.stringify(row))
  if (problems.some(row => (row.banPreview as { fits: boolean } | undefined)?.fits === false)) process.exitCode = 1
} finally {
  await Promise.race([send('Browser.close').catch(() => {}), Bun.sleep(2000)])
  socket?.close()
  browser.kill()
  await Promise.race([browser.exited, Bun.sleep(5000)])
  void server.stop(true)
  // Edge's helper processes can outlive the browser and lock the profile. Stop only those using this temporary profile.
  const stopEdge = () => {
    if (process.platform !== 'win32') return
    const filter = `Name = 'msedge.exe' AND CommandLine LIKE '%${profile.split(/[\\/]/).pop()}%'`
    Bun.spawnSync(
      [
        'powershell',
        '-NoProfile',
        '-Command',
        `Get-CimInstance Win32_Process -Filter "${filter}" | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
  }
  let removed = false
  for (let attempt = 0; attempt < 20 && !removed; attempt++) {
    stopEdge()
    await Bun.sleep(500)
    try {
      rmSync(profile, { recursive: true, force: true })
      removed = !existsSync(profile)
    } catch {}
  }
  if (!removed) console.warn(`Could not remove the temporary Edge profile at ${profile}`)
}
process.exit(process.exitCode ?? 0)
