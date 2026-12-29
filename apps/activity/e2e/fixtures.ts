import type { LobbyArrangeStrategy, LobbySnapshot } from '../src/client/stores'
import type { Locator, Page, TestInfo } from '@playwright/test'
import { expect, test as playwright } from '@playwright/test'
import { startEdge } from './edge'
import { startGalleryServer } from './gallery-server'

export const lobbyPath = '/activity-lobby/gallery-lobby'
const snapshotPath = '/api/lobby/gallery-lobby'
export const seats = (page: Page) => page.locator('[data-slot]')
export const overview = (page: Page) => page.getByRole('button', { name: /^(close )?lobby overview$/i })
export const steam = (page: Page) => page.getByRole('button', { name: /Steam .*link|Steam link/i })
export const minRank = (page: Page) => page.getByRole('combobox', { name: 'Minimum matchmaking rank' })

export const test = playwright.extend<{ galleryNetwork: void }, { galleryOrigin: string }>({
  browser: [
    // eslint-disable-next-line no-empty-pattern -- Playwright requires fixture dependencies to be destructured.
    async ({}, use) => {
      const edge = await startEdge()
      try {
        await use(edge.browser)
      } finally {
        await edge.close()
      }
    },
    { scope: 'worker' },
  ],
  galleryOrigin: [
    // eslint-disable-next-line no-empty-pattern -- Playwright requires fixture dependencies to be destructured.
    async ({}, use) => {
      const gallery = await startGalleryServer()
      try {
        await use(gallery.origin)
      } finally {
        await gallery.close()
      }
    },
    { scope: 'worker' },
  ],
  baseURL: async ({ galleryOrigin }, use) => {
    await use(galleryOrigin)
  },
  galleryNetwork: [
    async ({ context, baseURL }, use) => {
      const errors: string[] = []
      context.on('page', page => page.on('pageerror', error => errors.push(error.message)))
      await context.route(
        url => url.origin !== baseURL,
        route => route.abort('blockedbyclient'),
      )
      await context.route('**/api/**', route => {
        const url = new URL(route.request().url())
        if (url.origin !== baseURL) return route.fallback()
        if (url.pathname === '/api/uploads/autosaves') return route.fulfill({ json: { uploads: [] } })
        if (url.pathname.startsWith('/api/lobby-ranks/')) {
          return route.fulfill({
            json: {
              options: [{ tier: 'tier3', rank: 3, roleId: null, label: 'Gladiator', color: null }],
            },
          })
        }
        return route.continue()
      })
      await use()
      await context.unrouteAll({ behavior: 'ignoreErrors' })
      expect(errors, 'uncaught browser errors').toEqual([])
    },
    { auto: true },
  ],
})

export async function openLobby(page: Page, testInfo: TestInfo, query: Record<string, string> = {}) {
  const features = testInfo.project.name.endsWith('features-on') ? 'on' : 'off'
  await page.goto(`${lobbyPath}?${new URLSearchParams({ features, ...query })}`, { waitUntil: 'domcontentloaded' })
  await expect(seats(page).first()).toBeVisible()
  await page.waitForFunction(() => window.galleryLobbySnapshot)
  let snapshot = await page.evaluate(() => window.galleryLobbySnapshot!)

  await page.route(`**${snapshotPath}`, route => route.fulfill({ json: snapshot }))
  await page.route(`**/api/lobby/${snapshot.mode}/config`, route => {
    const body = route.request().postDataJSON() as Partial<Pick<LobbySnapshot, 'minRole' | 'maxRole'>> &
      Partial<LobbySnapshot['draftConfig']>
    const { minRole, maxRole, ...config } = body
    snapshot = {
      ...snapshot,
      revision: snapshot.revision + 1,
      minRole: minRole === undefined ? snapshot.minRole : minRole,
      maxRole: maxRole === undefined ? snapshot.maxRole : maxRole,
      draftConfig: { ...snapshot.draftConfig, ...config },
    }
    return route.fulfill({ json: snapshot })
  })
  await page.route(`**/api/lobby/${snapshot.mode}/arrange`, route => {
    const { strategy } = route.request().postDataJSON() as { strategy: LobbyArrangeStrategy }
    const entries = snapshot.entries.slice()
    const first = strategy === 'balance' ? 1 : 0
    const moved = entries[first]!
    entries[first] = entries[4]!
    entries[4] = moved
    snapshot = {
      ...snapshot,
      entries,
      revision: snapshot.revision + 1,
      lastArrange: { strategy, at: snapshot.revision + 1 },
    }
    return route.fulfill({ json: snapshot })
  })

  return {
    async refresh() {
      const response = page.waitForResponse(candidate => new URL(candidate.url()).pathname === snapshotPath)
      await page.evaluate(() => document.dispatchEvent(new Event('gallery:refresh-lobby')))
      expect((await response).ok()).toBe(true)
    },
    publishSnapshot(displayName: string, minRole = snapshot.minRole) {
      const entries = snapshot.entries.slice()
      const player = entries[2]
      if (!player) throw new Error('The third fixture seat must be occupied')
      entries[2] = { ...player, displayName }
      snapshot = {
        ...snapshot,
        revision: snapshot.revision + 1,
        minRole,
        entries,
      }
    },
  }
}

export async function openDraft(page: Page, query: Record<string, string>) {
  await page.goto(`/embedded-draft?${new URLSearchParams(query)}`, { waitUntil: 'domcontentloaded' })
  await expect(overview(page)).toBeVisible()
}

export async function animationFrames(page: Page, count = 2) {
  await page.evaluate(
    frames =>
      new Promise<void>(resolve => {
        function next() {
          frames -= 1
          if (frames === 0) resolve()
          else requestAnimationFrame(next)
        }
        requestAnimationFrame(next)
      }),
    count,
  )
}

export async function changeVisibility(page: Page) {
  await page.evaluate(async () => {
    const setHidden = (hidden: boolean) => {
      Object.defineProperties(document, {
        visibilityState: { configurable: true, value: hidden ? 'hidden' : 'visible' },
        hidden: { configurable: true, value: hidden },
      })
    }
    try {
      window.dispatchEvent(new FocusEvent('blur'))
      setHidden(true)
      document.dispatchEvent(new Event('visibilitychange'))
      await Promise.resolve()
      setHidden(false)
      window.dispatchEvent(new FocusEvent('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
    } finally {
      Reflect.deleteProperty(document, 'visibilityState')
      Reflect.deleteProperty(document, 'hidden')
    }
  })
  await animationFrames(page)
}

export async function boundingBox(control: Locator) {
  await expect(control).toBeVisible()
  return control.evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect()
    return { x, y, width, height }
  })
}
