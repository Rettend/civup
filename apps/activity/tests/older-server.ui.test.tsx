import { createRouter } from '@solidjs/router'
import { cleanup, fireEvent, render, screen, waitFor, within } from '@solidjs/testing-library'
import { flush } from 'solid-js'
import { beforeEach, expect, test, vi } from 'vite-plus/test'
import { getLeaders } from '@civup/game'
import { t } from '../src/client/client/i18n'
import LeadersPage from '../src/client/client/LeadersPage'
import ModeratorTools from '../src/client/client/ModeratorTools'
import { chooseLanguage } from '../src/client/client/preferences'
import ProfilePage from '../src/client/client/ProfilePage'
import { readPublic } from '../src/client/client/public-data'
import { forgetServer } from '../src/client/client/server-features'

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), identity: null as string | null }))
vi.mock('../src/client/lib/activity-request', async importOriginal => ({
  ...(await importOriginal<object>()),
  activityApiGet: mocks.get,
  activityApiPost: mocks.post,
}))
vi.mock('../src/client/client/account', async importOriginal => ({
  ...(await importOriginal<object>()),
  account: () => (mocks.identity ? { accountId: mocks.identity, playerId: mocks.identity, isModerator: true } : null),
}))

const [strong, weak, rare] = getLeaders('live')
const season = { selection: 4, id: 'season-4', label: 'Season 4' }
const row = (leader: typeof strong, picks: number, wins: number) => ({
  leaderId: leader!.id,
  leaderName: leader!.name,
  picks,
  wins,
  bans: 5,
  poolGames: 100,
  pickRate: picks,
  banRate: 5,
  firstPlaceRate: (wins / picks) * 100,
})
const period = { id: 'one', label: 'Draft period', updatedAt: 1000 }
const leaderPage = (items: object[], nextOffset: number | null = null) => ({
  items,
  nextOffset,
  period,
  ready: true,
  completedMatchCount: 100,
})
const profile = {
  player: { playerId: '101', displayName: 'Ana', avatarUrl: null },
  season,
  record: { games: 40, wins: 20, losses: 20, draws: 0, podiums: 0, firstPlaceRate: 50 },
  leaders: [],
  factions: [],
  ranks: [],
  ratings: [],
  modes: [],
}

const refuse = (status: number, error: string) => Response.json({ error }, { status })
const noRoute = () => new Response('404 Not Found', { status: 404, headers: { 'Content-Type': 'application/json' } })

/** What a server without the newer statistics answers. */
function olderAnswer(url: URL) {
  const path = url.pathname.replace(/^.*\/statistics/, '')
  const query = url.searchParams
  if (path === '/leaders') {
    if (!['picks', 'bans', 'winRate'].includes(query.get('sort') ?? 'picks'))
      return refuse(400, 'Sort by picks, bans, or win rate.')
    if (Number(query.get('limit')) > 50) return refuse(400, 'Choose a number from 1 to 50.')
    return Response.json(
      query.get('offset') === '0'
        ? leaderPage([row(weak, 80, 24), row(strong, 40, 30)], 50)
        : leaderPage([row(rare, 4, 4)]),
    )
  }
  if (path.startsWith('/leaders/')) return query.size ? refuse(400, 'Choose supported filters once each.') : noRoute()
  if (path.endsWith('/matchups')) return noRoute()
  if (path === '/players/101') return Response.json(profile)
  return Response.json({ items: [], nextCursor: null, season })
}

function serve(answer: (url: URL) => Response) {
  const requested: string[] = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input instanceof Request ? input.url : input), 'http://localhost')
      requested.push(url.pathname.replace(/^.*\/statistics/, '') + url.search)
      return answer(url)
    }),
  )
  return requested
}

function open(path: string, route: string, component: typeof LeadersPage) {
  window.history.replaceState(null, '', path)
  const Router = createRouter({ routes: [{ path: route, component }] })
  return render(() => <Router />)
}

const rowNames = () =>
  within(screen.getByRole('table'))
    .getAllByRole('rowheader')
    .map(cell => cell.textContent)

beforeEach(() => {
  chooseLanguage('en')
  forgetServer()
  mocks.identity = null
  mocks.get.mockReset()
  mocks.post.mockReset()
  flush()
})

test('an older server still lists every leader, without tiers, and is asked for them only once', async () => {
  const requested = serve(olderAnswer)
  open('/leaders', '/leaders/:leaderId?', LeadersPage)
  await waitFor(() => expect(rowNames()).toEqual([weak!.name, strong!.name, rare!.name]))
  expect(screen.queryByRole('button', { name: t('stats_tier') })).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
  // A leader with few picks doesn't top the win rates.
  fireEvent.click(screen.getByRole('button', { name: t('win_rate') }))
  await waitFor(() => expect(rowNames()).toEqual([strong!.name, weak!.name, rare!.name]))
  const tierRequests = () => requested.filter(path => path.includes('sort=tier')).length
  expect(tierRequests()).toBe(1)
  cleanup()
  open('/leaders', '/leaders/:leaderId?', LeadersPage)
  await waitFor(() => expect(rowNames()).toHaveLength(3))
  expect(tierRequests()).toBe(1)
})

test("an older server's leader page leaves out the best players and the tier", async () => {
  const requested = serve(olderAnswer)
  open(`/leaders/${strong!.id}`, '/leaders/:leaderId?', LeadersPage)
  await waitFor(() => expect(requested.some(path => path.startsWith(`/leaders/${strong!.id}?`))).toBe(true))
  await waitFor(() => expect(screen.queryByText(t('stats_best_players'))).toBeNull())
  await waitFor(() => expect(screen.getByRole('heading', { name: strong!.name })).toBeTruthy())
  expect(screen.queryByText(t('stats_tier'))).toBeNull()
  expect(screen.queryByRole('alert')).toBeNull()
})

test('an older server has no Players tab on a profile', async () => {
  const requested = serve(olderAnswer)
  open('/p/101/players', '/p/:playerId/:tab?', ProfilePage)
  await waitFor(() => expect(requested.some(path => path.startsWith('/players/101/matchups'))).toBe(true))
  await waitFor(() => expect(screen.queryByRole('link', { name: t('stats_players') })).toBeNull())
  expect(screen.queryByRole('alert')).toBeNull()
})

test('a real failure shows the error and a retry that works', async () => {
  let down = true
  serve(url => (down ? refuse(500, 'Could not load these statistics.') : olderAnswer(url)))
  open('/leaders?scope=squad', '/leaders/:leaderId?', LeadersPage)
  const retry = await screen.findByRole('button', { name: t('retry') })
  down = false
  fireEvent.click(retry)
  await waitFor(() => expect(rowNames()).toHaveLength(3))
})

test("an unknown player or leader isn't taken for a missing route", async () => {
  let answer = () => refuse(404, 'Player not found.')
  const requested = serve(() => answer())
  const signal = new AbortController().signal
  expect(await readPublic('/players/1/matchups?mode=2v2', signal)).toEqual({ status: 'missing' })
  answer = noRoute
  expect(await readPublic('/players/1/matchups?mode=2v2', signal)).toMatchObject({ unsupported: true })
  expect(await readPublic('/players/2/matchups?mode=2v2', signal)).toMatchObject({ unsupported: true })
  expect(requested).toHaveLength(2)
})

function moderation(read: (url: URL) => Response) {
  mocks.identity = 'moderator-one'
  mocks.get.mockImplementation(async (path: string) => {
    if (path === '/api/moderation/activity-features') return { enabled: false }
    if (path === '/api/moderation/accounts') return { moderators: [] }
    return { changes: [] }
  })
  const requested = serve(read)
  render(() => <ModeratorTools />)
  return requested
}
const featureSwitch = () => screen.queryByRole('switch', { name: t('activity_features_label') })

test('an older server gets no switch for the new Activity', async () => {
  const requested = moderation(olderAnswer)
  await waitFor(() => expect(requested).toHaveLength(1))
  await new Promise(resolve => setTimeout(resolve, 0))
  flush()
  expect(featureSwitch()).toBeNull()
  expect(mocks.get).not.toHaveBeenCalledWith('/api/moderation/activity-features')
})

test('a newer server keeps the switch', async () => {
  moderation(() => Response.json(leaderPage([])))
  await waitFor(() => expect(featureSwitch()).toBeTruthy())
})

test("the switch's load failure can be retried", async () => {
  let down = true
  moderation(() => (down ? refuse(503, 'Could not load these statistics.') : Response.json(leaderPage([]))))
  await screen.findByText(t('activity_features_load_failed'))
  expect(featureSwitch()).toBeNull()
  down = false
  fireEvent.click(screen.getByRole('button', { name: t('retry') }))
  await waitFor(() => expect(featureSwitch()).toBeTruthy())
})

async function uploadMessage(status: number, error: string, code?: string) {
  // Each app session asks once, so each case starts with fresh modules.
  vi.resetModules()
  const preferences = await import('../src/client/client/preferences')
  await preferences.chooseLanguage('en')
  const { ApiError } = await import('@civup/utils')
  mocks.post.mockRejectedValue(new ApiError(error, status, { error, code }))
  const { companionText } = await import('../src/client/client/CompanionFeedback')
  render(() => <p data-testid="message">{companionText('upload_limit')}</p>)
  return () => screen.getByTestId('message').textContent
}

test('a server with uploads off says so instead of blaming the size', async () => {
  const text = "Saved games can't be uploaded here yet."
  const message = await uploadMessage(413, text, 'uploads_disabled')
  await waitFor(() => expect(message()).toBe(text))
})

test('a recording that really is too large still says so', async () => {
  const message = await uploadMessage(404, 'Match not found.')
  await waitFor(() => expect(message()).toBe(t('recording_upload_limit')))
})
