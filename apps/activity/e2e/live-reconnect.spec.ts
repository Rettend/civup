import type { Page, TestInfo } from '@playwright/test'
import { expect } from '@playwright/test'
import { RETURN_REFRESH_THROTTLE_MS } from '../src/client/activity/route-policy'
import { STALE_SOCKET_GRACE_MS, STALE_SOCKET_MIN_OPEN_MS } from '../src/client/lib/socket-staleness'
import { livePlayers, openLiveLobby } from './activity-live'
import { test } from './fixtures'

// The real Activity lobby against a fake bot whose sockets can go quiet, close, or stay unreachable.
const seat = (page: Page, slot: number) => page.locator(`[data-slot="${slot}"]`)
const newcomer = { playerId: 'live-newcomer', displayName: 'Nia Newcomer' }
const latecomer = { playerId: 'live-latecomer', displayName: 'Lea Latecomer' }
// PartySocket's retry budget for each connection (SESSION_SOCKET_MAX_RETRIES).
const SOCKET_RETRIES = 12

async function open(page: Page, testInfo: TestInfo) {
  await page.clock.install()
  const features = testInfo.project.name.endsWith('features-on') ? 'on' : 'off'
  return openLiveLobby(page, { viewer: 'host', delayMs: 0, features })
}

/**
 * Requests that belong to the lobby and its connections. The feature switches and the social presence (with its inbox
 * counts) refresh once a minute while the Activity is in the foreground; they are separate from the lobby connection.
 */
const lobbyRequests = (requests: { path: string }[]) =>
  requests.filter(
    request => request.path !== '/api/public/activity-features' && !request.path.startsWith('/api/social/'),
  )

/** Lets the launch request age past the return throttle, so the next return fetches the current state. */
async function outlastReturnThrottle(page: Page) {
  await page.clock.runFor(RETURN_REFRESH_THROTTLE_MS + 1_000)
}

test('focusing the Activity catches up at once when its connection went quiet, and replaces that connection', async ({
  page,
}, testInfo) => {
  const bot = await open(page, testInfo)
  await outlastReturnThrottle(page)
  await bot.setPage({ focused: false })
  bot.silenceSockets()
  bot.joinFromDiscord(3, newcomer)
  const sessionOpens = bot.socketOpenCount('session')
  const launches = bot.launchRequests.length

  await bot.setPage({ focused: true })

  await expect(seat(page, 3)).toContainText(newcomer.displayName, { timeout: 2_000 })
  expect(bot.launchRequests.length).toBe(launches + 1)
  await page.clock.runFor(STALE_SOCKET_GRACE_MS + STALE_SOCKET_MIN_OPEN_MS)
  await expect.poll(() => bot.socketOpenCount('session')).toBe(sessionOpens + 1)
  await expect.poll(() => bot.openSockets('session')).toBe(1)

  // The new connection delivers live updates again.
  bot.joinFromDiscord(4, latecomer)
  await expect(seat(page, 4)).toContainText(latecomer.displayName)
})

test('focusing the Activity five times within the throttle fetches the current state once', async ({
  page,
}, testInfo) => {
  const bot = await open(page, testInfo)
  await outlastReturnThrottle(page)
  const launches = bot.launchRequests.length

  for (let focus = 0; focus < 5; focus += 1) {
    await bot.setPage({ focused: false })
    await bot.setPage({ focused: true })
    await page.clock.runFor(1_500)
  }

  await expect.poll(() => bot.launchRequests.length).toBe(launches + 1)
  await page.clock.runFor(1_000)
  expect(bot.launchRequests.length).toBe(launches + 1)
})

test('clicking elsewhere in Discord or shrinking to the mini view keeps the lobby live', async ({ page }, testInfo) => {
  const bot = await open(page, testInfo)
  const opens = bot.socketOpens.length
  const launches = bot.launchRequests.length

  await bot.setPage({ focused: false })
  await page.clock.runFor(30_000)
  bot.joinFromDiscord(3, newcomer)
  await expect(seat(page, 3)).toContainText(newcomer.displayName)

  // Discord's picture-in-picture view while browsing other channels.
  const viewport = page.viewportSize()!
  await page.setViewportSize({ width: 400, height: 225 })
  await page.clock.runFor(30_000)
  bot.joinFromDiscord(4, latecomer)
  await page.clock.runFor(1_000)
  await page.setViewportSize(viewport)
  await expect(seat(page, 4)).toContainText(latecomer.displayName)

  expect(bot.openSockets('session')).toBe(1)
  expect(bot.openSockets('activity')).toBe(1)
  expect(bot.socketOpens.length, 'no reconnects').toBe(opens)
  expect(bot.launchRequests.length, 'live updates, not fetches').toBe(launches)
})

test('an idle Activity sends nothing over its sockets and makes no lobby requests', async ({ page }, testInfo) => {
  const bot = await open(page, testInfo)
  const frames = bot.socketFrames.length
  const requests = bot.requests.length

  await page.clock.runFor(60_000)
  await page.clock.runFor(60_000)

  expect(bot.socketFrames.slice(frames)).toEqual([])
  expect(lobbyRequests(bot.requests.slice(requests))).toEqual([])
  expect(bot.openSockets('session')).toBe(1)
})

test('a lobby that changed while the Activity was hidden is current again once it is shown', async ({
  page,
}, testInfo) => {
  const bot = await open(page, testInfo)
  await bot.setPage({ visibility: 'hidden', focused: false })
  await expect.poll(() => bot.openSockets('session')).toBe(0)

  bot.joinFromDiscord(3, newcomer)
  await bot.setPage({ visibility: 'visible', focused: true })

  await expect(seat(page, 3)).toContainText(newcomer.displayName)
  await expect(seat(page, 0)).toContainText(livePlayers.host.displayName)
})

test('a hidden Activity does not reconnect or make requests, even when its sockets close', async ({
  page,
}, testInfo) => {
  const bot = await open(page, testInfo)
  const presence = () => bot.requests.filter(request => request.path === '/api/social/presence').length
  const presenceBefore = presence()
  await bot.closeSockets()
  await bot.setPage({ visibility: 'hidden', focused: false })
  // With social features on, hiding the Activity tells friends once that the player went to the background.
  if (presenceBefore > 0) await expect.poll(presence).toBe(presenceBefore + 1)
  const opensWhileHidden = bot.socketOpens.length
  const requestsWhileHidden = bot.requests.length

  for (let minute = 0; minute < 5; minute += 1) await page.clock.runFor(60_000)

  expect(bot.socketOpens.length).toBe(opensWhileHidden)
  expect(bot.requests.slice(requestsWhileHidden)).toEqual([])
})

test('focus brings the lobby back even when Discord still reports the Activity as hidden', async ({
  page,
}, testInfo) => {
  const bot = await open(page, testInfo)
  await bot.setPage({ visibility: 'hidden', focused: false })
  await expect.poll(() => bot.openSockets('session')).toBe(0)
  bot.joinFromDiscord(3, newcomer)

  await bot.setPage({ focused: true })

  await expect(seat(page, 3)).toContainText(newcomer.displayName)
  await expect.poll(() => bot.openSockets('session')).toBe(1)
})

test('coming back online catches up a connection that went quiet', async ({ page }, testInfo) => {
  const bot = await open(page, testInfo)
  await outlastReturnThrottle(page)
  bot.silenceSockets()
  bot.joinFromDiscord(3, newcomer)

  await bot.setPage({ event: 'online' })

  await expect(seat(page, 3)).toContainText(newcomer.displayName, { timeout: 2_000 })
})

/**
 * Closes every socket and refuses new ones until both the lobby connection and the channel feed have used up their
 * retries. The two retry on their own schedules, so the notice can appear while the feed still has retries left.
 */
async function exhaustRetries(page: Page, bot: Awaited<ReturnType<typeof open>>) {
  const session = bot.socketOpenCount('session')
  const feed = bot.socketOpenCount('activity')
  bot.refuseSockets = true
  await bot.closeSockets()
  const gaveUp = () =>
    bot.socketOpenCount('session') - session >= SOCKET_RETRIES &&
    bot.socketOpenCount('activity') - feed >= SOCKET_RETRIES
  for (let step = 0; step < 60 && !gaveUp(); step += 1) await page.clock.runFor(5_000)
  expect(bot.socketOpenCount('session') - session, 'lobby connection retries').toBe(SOCKET_RETRIES)
  expect(bot.socketOpenCount('activity') - feed, 'channel feed retries').toBe(SOCKET_RETRIES)
}

test('after reconnecting gives up, the lobby says so and focusing the Activity tries again', async ({
  page,
}, testInfo) => {
  const bot = await open(page, testInfo)
  await exhaustRetries(page, bot)

  const lost = page.getByRole('alert').filter({ hasText: /connection/i })
  await expect(lost).toBeVisible()
  const attempts = bot.socketOpens.length
  for (let minute = 0; minute < 3; minute += 1) await page.clock.runFor(60_000)
  expect(bot.socketOpens.length, 'no more attempts after giving up').toBe(attempts)

  bot.refuseSockets = false
  bot.joinFromDiscord(3, newcomer)
  await bot.setPage({ focused: false })
  await bot.setPage({ focused: true })

  await expect(seat(page, 3)).toContainText(newcomer.displayName)
  await expect(lost).toBeHidden()
  await expect.poll(() => bot.openSockets('session')).toBe(1)
  await expect.poll(() => bot.openSockets('activity')).toBe(1)
})

test('the Reconnect button restores a lobby whose connection gave up', async ({ page }, testInfo) => {
  const bot = await open(page, testInfo)
  await exhaustRetries(page, bot)

  const reconnect = page.getByRole('button', { name: 'Reconnect' })
  await expect(reconnect).toBeVisible()
  bot.refuseSockets = false
  bot.joinFromDiscord(3, newcomer)
  const launches = bot.launchRequests.length
  await reconnect.click()

  await expect(seat(page, 3)).toContainText(newcomer.displayName)
  await expect(reconnect).toBeHidden()
  expect(bot.launchRequests.length, 'Reconnect always fetches').toBeGreaterThan(launches)
})
