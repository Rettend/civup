import type { Page } from '@playwright/test'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { expect } from '@playwright/test'
import pixelmatch from 'pixelmatch'
import { PNG } from 'pngjs'
import { animationFrames, minRank, openLobby, test } from './fixtures'

const local = resolve(import.meta.dirname, '../../../.local')
const baselines = join(local, 'ui-baselines', '1536x816')
const diffs = join(local, 'ui-baseline-diffs', '1536x816')

interface State {
  name: string
  route?: string
  lobby?: 'host' | 'member' | 'dropdown'
  ready?: (page: Page) => Promise<void>
}

const states: State[] = [
  { name: 'lobby-host', lobby: 'host' },
  { name: 'lobby-member', lobby: 'member' },
  { name: 'lobby-dropdown', lobby: 'dropdown' },
  { name: 'draft-bans', route: '/embedded-draft?phase=ban' },
  { name: 'draft-picks-own-pick', route: '/embedded-draft?turn=picked' },
  { name: 'draft-map-vote', route: '/embedded-draft?phase=map-vote' },
  { name: 'draft-map-reveal', route: '/embedded-draft?phase=map-reveal' },
  { name: 'draft-completed', route: '/embedded-draft?phase=complete' },
  { name: 'lobby-overview', route: '/lobby-overview' },
  {
    name: 'saved-games',
    route: '/saved-games',
    ready: async page => {
      await expect(page.getByRole('heading', { name: 'Saved Games' })).toBeVisible()
      await expect(page.getByRole('button', { name: 'Refresh saved games' })).toBeEnabled()
    },
  },
  ...['scrapped', 'timeout', 'reverted', 'reported', 'error'].map(kind => ({
    name: `status-${kind}`,
    route: `/status/${kind}`,
    ready: async (page: Page) => {
      await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
    },
  })),
  {
    name: 'ui-scale-panel',
    route: '/embedded-draft?phase=pick',
    ready: async page => {
      await page.getByRole('button', { name: 'UI Scale', exact: true }).click()
      await expect(page.getByRole('dialog', { name: 'UI scale settings' })).toBeVisible()
    },
  },
]

test('capture or compare the Activity gallery baselines', async ({ page }, testInfo) => {
  test.setTimeout(85_000)
  const update = testInfo.config.updateSnapshots === 'all'
  await mkdir(update ? baselines : diffs, { recursive: true })
  const changes: string[] = []
  await page.clock.setFixedTime(new Date('2026-01-10T18:00:00Z'))
  for (const state of states) {
    await test.step(state.name, async () => {
      if (state.lobby) {
        await openLobby(page, testInfo, {
          viewer: state.lobby === 'member' ? 'member' : 'host',
          motion: 'reduced',
        })
        if (state.lobby === 'dropdown') {
          await minRank(page).click()
          await expect(page.getByRole('option', { name: 'Gladiator' })).toBeVisible()
        }
      } else {
        const route = new URL(state.route!, 'http://localhost')
        route.searchParams.set('motion', 'reduced')
        await page.goto(`${route.pathname}${route.search}`, { waitUntil: 'domcontentloaded' })
        await expect(page.locator('#root').locator(':scope > :visible').first()).toBeVisible()
        await state.ready?.(page)
      }
      await page.evaluate(async () => {
        await document.fonts.ready
        await Promise.allSettled(Array.from(document.images, image => image.decode()))
      })
      await expect(page.locator('img[src*="/leaders-full/"].opacity-0')).toHaveCount(0)
      await animationFrames(page)
      const screenshot = await page.screenshot({ animations: 'disabled', caret: 'hide' })
      const baseline = join(baselines, `${state.name}.png`)
      if (update) {
        await writeFile(baseline, screenshot)
        return
      }
      const previous = await readFile(baseline).catch(error => {
        if (error.code !== 'ENOENT') throw error
        return null
      })
      const diffPath = join(diffs, `${state.name}.png`)
      await rm(diffPath, { force: true })
      if (!previous) {
        changes.push(`${state.name}: missing baseline`)
        return
      }
      const expected = PNG.sync.read(previous)
      const actual = PNG.sync.read(screenshot)
      if (expected.width !== actual.width || expected.height !== actual.height) {
        changes.push(
          `${state.name}: size changed (${expected.width}×${expected.height} → ${actual.width}×${actual.height})`,
        )
        return
      }
      const diff = new PNG({ width: actual.width, height: actual.height })
      const changed = pixelmatch(expected.data, actual.data, diff.data, actual.width, actual.height)
      if (changed) {
        await writeFile(diffPath, PNG.sync.write(diff))
        changes.push(`${state.name}: ${changed} changed pixels`)
      }
    })
  }
  if (update) {
    process.stdout.write(`Captured ${states.length} baselines in ${baselines}\n`)
    return
  }
  const summary = `${changes.length} of ${states.length} states changed.\n${changes.join('\n')}`
  const summaryPath = join(diffs, 'summary.txt')
  await writeFile(summaryPath, `${summary.trimEnd()}\n`)
  process.stdout.write(`${summary}\n${summaryPath}\n`)
  expect(changes, `Review ${summaryPath}`).toEqual([])
})
