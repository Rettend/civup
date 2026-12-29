import type { LiveViewer } from './activity-live'
import type { Page, TestInfo } from '@playwright/test'
import { expect } from '@playwright/test'
import { LOBBY_CHANGED_ERROR, livePlayers, openLiveLobby } from './activity-live'
import { test } from './fixtures'

// The real Activity (shell, lobby route and session sockets) against a bot that takes this long to answer.
const DELAY_MS = 1_500

const seat = (page: Page, slot: number) => page.locator(`[data-slot="${slot}"]`)
const spinner = (page: Page) => page.locator('.i-gg\\:spinner')
const mapVote = (page: Page) => page.getByRole('switch', { name: 'Map Vote' })

function open(
  page: Page,
  testInfo: TestInfo,
  viewer: LiveViewer,
  reject?: Parameters<typeof openLiveLobby>[1]['reject'],
) {
  const features = testInfo.project.name.endsWith('features-on') ? 'on' : 'off'
  return openLiveLobby(page, { viewer, delayMs: DELAY_MS, features, reject })
}

/** Records which seat shows the player on every frame, so a test can tell whether an older seat ever came back. */
async function trackSeat(page: Page, displayName: string) {
  await page.evaluate(name => {
    const trail: string[] = []
    Reflect.set(window, '__seatTrail', trail)
    const check = () => {
      const seats = Array.from(document.querySelectorAll('[data-slot]'))
        .filter(element => element.textContent?.includes(name))
        .map(element => element.getAttribute('data-slot'))
      const value = seats.join(',') || '-'
      if (trail.at(-1) !== value) trail.push(value)
      requestAnimationFrame(check)
    }
    check()
  }, displayName)
  return {
    /** Seats shown from the first frame that showed `last` onward. */
    async after(last: number) {
      const trail = await page.evaluate(() => Reflect.get(window, '__seatTrail') as string[])
      const start = trail.indexOf(String(last))
      expect(start, `seat ${last} was never shown: ${trail.join(' > ')}`).toBeGreaterThanOrEqual(0)
      return trail.slice(start)
    },
  }
}

/** Expects the player's last pick to stay on screen once shown, without an earlier pick coming back. */
async function expectNoEarlierSeat(tracker: Awaited<ReturnType<typeof trackSeat>>, earlier: number[], last: number) {
  const shown = await tracker.after(last)
  expect(shown.filter(value => value.split(',').some(slot => earlier.includes(Number(slot))))).toEqual([])
}

async function expectNoLobbyChangedError(page: Page) {
  await expect(page.getByText(LOBBY_CHANGED_ERROR)).toHaveCount(0)
  await expect(page.getByText('Lobby changed; please retry.')).toHaveCount(0)
}

const sentSeats = (changes: { path: string; body: Record<string, unknown> }[]) =>
  changes.map(change => (change.path.endsWith('/place') ? change.body.targetSlot : change.path.split('/').at(-1)))

/** A moved seat lands under the pointer and opens its player card. Leaving it while the move saves used to freeze the page. */
async function leaveMovedSeat(page: Page, slot: number) {
  await seat(page, slot).hover()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.mouse.move(1, 1)
  await expect(page.getByRole('dialog')).toBeHidden()
}

test('the host moves twice and changes a setting while the first move saves', async ({ page }, testInfo) => {
  const bot = await open(page, testInfo, 'host')
  const { displayName, playerId } = livePlayers.host

  const tracker = await trackSeat(page, displayName)

  await seat(page, 5).click()
  await expect(seat(page, 5)).toContainText(displayName)
  await expect(spinner(page)).toBeVisible()
  await leaveMovedSeat(page, 5)
  await seat(page, 6).click()
  await mapVote(page).click()

  await expect(seat(page, 6)).toContainText(displayName)
  await expect(seat(page, 5)).not.toContainText(displayName)
  await expect(mapVote(page)).toHaveAttribute('aria-checked', 'true')
  // The second move and the setting wait for the first move, so the bot never sees them race.
  expect(bot.changes).toHaveLength(1)

  await bot.settled()
  await expect(spinner(page)).toBeHidden({ timeout: 1_000 })
  expect(sentSeats(bot.changes)).toEqual([5, 6, 'config'])
  expect(bot.lobby.entries[6]?.playerId).toBe(playerId)
  expect(bot.lobby.draftConfig.mapVoteEnabled).toBe(true)
  await expectNoEarlierSeat(tracker, [0, 5], 6)
  await expectNoLobbyChangedError(page)
  await expect(seat(page, 6)).toContainText(displayName)
  await expect(seat(page, 0)).not.toContainText(displayName)
  await expect(mapVote(page)).toHaveAttribute('aria-checked', 'true')
})

test('a player moves twice while the first move saves', async ({ page }, testInfo) => {
  const bot = await open(page, testInfo, 'member')
  const { displayName, playerId } = livePlayers.member
  const tracker = await trackSeat(page, displayName)

  await seat(page, 5).click()
  await expect(seat(page, 5)).toContainText(displayName)
  await expect(spinner(page)).toBeVisible()
  await leaveMovedSeat(page, 5)
  await seat(page, 6).click()

  await expect(seat(page, 6)).toContainText(displayName)
  await expect(seat(page, 5)).not.toContainText(displayName)
  expect(bot.changes).toHaveLength(1)

  // The first move lands first; the newer pick stays on screen.
  await expect.poll(() => bot.answered.length).toBe(1)
  await expect(seat(page, 6)).toContainText(displayName)

  await bot.settled()
  await expect(spinner(page)).toBeHidden({ timeout: 1_000 })
  expect(sentSeats(bot.changes)).toEqual([5, 6])
  expect(bot.lobby.entries[6]?.playerId).toBe(playerId)
  await expectNoEarlierSeat(tracker, [1, 5], 6)
  await expectNoLobbyChangedError(page)
  await expect(seat(page, 6)).toContainText(displayName)
  await expect(seat(page, 1)).not.toContainText(displayName)
})

test('a player picks three seats quickly and ends on the last one', async ({ page }, testInfo) => {
  const bot = await open(page, testInfo, 'member')
  const { displayName, playerId } = livePlayers.member
  const tracker = await trackSeat(page, displayName)

  for (const slot of [5, 6, 7]) {
    await seat(page, slot).click()
    await expect(seat(page, slot)).toContainText(displayName)
    await page.mouse.move(1, 1)
  }

  await bot.settled()
  await expect(spinner(page)).toBeHidden({ timeout: 1_000 })
  // Seat 6 was replaced by seat 7 before it was sent.
  expect(sentSeats(bot.changes)).toEqual([5, 7])
  expect(bot.lobby.entries[7]?.playerId).toBe(playerId)
  await expect(seat(page, 7)).toContainText(displayName)
  await expectNoEarlierSeat(tracker, [1, 5, 6], 7)
  await expectNoLobbyChangedError(page)
})

test('a player joining from outside the lobby picks another seat while the join saves', async ({ page }, testInfo) => {
  const bot = await open(page, testInfo, 'guest')
  const { displayName, playerId } = livePlayers.guest

  await seat(page, 5).click()
  await expect(seat(page, 5)).toContainText(displayName)
  await expect(spinner(page)).toBeVisible()
  await page.mouse.move(1, 1)
  await seat(page, 6).click()

  await expect(seat(page, 6)).toContainText(displayName)
  await expect(seat(page, 5)).not.toContainText(displayName)
  expect(bot.changes).toHaveLength(1)

  // The join lands first; the newer pick stays on screen.
  await expect.poll(() => bot.answered.length).toBe(1)
  await expect(seat(page, 6)).toContainText(displayName)
  await expect(seat(page, 5)).not.toContainText(displayName)

  await bot.settled()
  await expect(spinner(page)).toBeHidden({ timeout: 1_000 })
  expect(sentSeats(bot.changes)).toEqual([5, 6])
  expect(bot.lobby.entries[6]?.playerId).toBe(playerId)
  await expect(seat(page, 6)).toContainText(displayName)
  await expectNoLobbyChangedError(page)
})

test('a refused move goes back without undoing a setting saved at the same time', async ({ page }, testInfo) => {
  const refusal = 'That seat was just taken.'
  const bot = await open(page, testInfo, 'host', change => (change.path.endsWith('/place') ? refusal : null))
  const { displayName } = livePlayers.host

  await seat(page, 5).click()
  await expect(seat(page, 5)).toContainText(displayName)
  await page.mouse.move(1, 1)
  await mapVote(page).click()
  await expect(mapVote(page)).toHaveAttribute('aria-checked', 'true')

  await bot.settled()
  await expect(page.getByText(refusal)).toBeVisible()
  await expect(spinner(page)).toBeHidden({ timeout: 1_000 })
  await expect(seat(page, 0)).toContainText(displayName)
  await expect(seat(page, 5)).not.toContainText(displayName)
  await expect(mapVote(page)).toHaveAttribute('aria-checked', 'true')
})

test('moving seats and changing settings never shows the page loading notice', async ({ page }, testInfo) => {
  // Watches from the first frame, including the Activity opening its lobby.
  await page.addInitScript(() => {
    const seen: string[] = []
    Reflect.set(window, '__loadingSeen', seen)
    const check = () => {
      for (const element of document.querySelectorAll('[role="status"]')) {
        if (element.closest('.social-chat')) continue
        if (element.textContent?.includes('Loading')) seen.push(`${location.pathname} ${element.textContent}`)
      }
      requestAnimationFrame(check)
    }
    requestAnimationFrame(check)
  })
  const bot = await open(page, testInfo, 'host')
  const { displayName } = livePlayers.host

  await seat(page, 5).click()
  await expect(seat(page, 5)).toContainText(displayName)
  await page.mouse.move(1, 1)
  await bot.setPage({ focused: false })
  await bot.setPage({ focused: true })
  await seat(page, 6).click()
  await page.mouse.move(1, 1)
  await mapVote(page).click()
  await bot.settled()
  await page.waitForTimeout(500)

  expect(await page.evaluate(() => Reflect.get(window, '__loadingSeen') as string[])).toEqual([])
})
