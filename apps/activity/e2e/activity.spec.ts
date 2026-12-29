import type { Locator, Page } from '@playwright/test'
import { expect } from '@playwright/test'
import {
  animationFrames,
  boundingBox,
  changeVisibility,
  minRank,
  openDraft,
  openLobby,
  overview,
  seats,
  steam,
  test,
} from './fixtures'

test('corner controls line up from lobby setup through each draft phase, overview and saved games', async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000)
  // The draft eagerly preloads every leader. This layout check only needs the header and its controls.
  await page.route('**/assets/leaders-full/**', route => route.abort())
  await page.clock.setFixedTime(new Date('2026-01-10T18:00:00Z'))
  await openLobby(page, testInfo)
  const expected = { steam: await boundingBox(steam(page)), overview: await boundingBox(overview(page)) }
  for (const [phase, label] of [
    ['map-vote', 'MAP VOTING'],
    ['map-reveal', 'MAP VOTING'],
    ['ban', 'BAN PHASE'],
    ['pick', 'PICK PHASE'],
    ['complete', 'You can close the activity!'],
  ] as const) {
    await test.step(phase, async () => {
      await openDraft(page, { phase })
      await expect(page.getByText(label, { exact: true })).toBeVisible()
      expect(await boundingBox(steam(page)), 'Steam button').toEqual(expected.steam)
      expect(await boundingBox(overview(page)), 'lobby overview button').toEqual(expected.overview)
    })
  }
  await page.goto('/lobby-overview', { waitUntil: 'domcontentloaded' })
  expect(await boundingBox(overview(page))).toEqual(expected.overview)
  await expect(steam(page)).toHaveCount(0)
  await page.goto('/saved-games', { waitUntil: 'domcontentloaded' })
  await expect(page.getByRole('heading', { name: 'Saved Games' })).toBeVisible()
  expect(await boundingBox(overview(page))).toEqual(expected.overview)
  await expect(steam(page)).toHaveCount(0)
})

test('occupied, empty and joinable seats have matching heights', async ({ page }, testInfo) => {
  for (const { query, count } of [
    { query: {}, count: 8 },
    { query: { viewer: 'member' }, count: 8 },
    { query: { viewer: 'guest' }, count: 8 },
    { query: { roster: 'ffa' }, count: 12 },
  ] satisfies { query: Record<string, string>; count: number }[]) {
    await openLobby(page, testInfo, query)
    await expect(seats(page)).toHaveCount(count)
    const heights = await seats(page).evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height))
    expect(Math.max(...heights) - Math.min(...heights), JSON.stringify(query)).toBeLessThan(0.5)
  }
})

for (const [viewer, targetSlot] of [
  ['host', 4],
  ['member', 7],
] as const) {
  test(`seat drag without native drag events as ${viewer} highlights the target and moves the player`, async ({
    page,
  }, testInfo) => {
    await openLobby(page, testInfo, { viewer })
    const snapshot = await page.evaluate(() => window.galleryLobbySnapshot!)
    const player = snapshot.entries[1]!
    const entries = snapshot.entries.slice()
    entries[1] = entries[targetSlot]!
    entries[targetSlot] = player
    const moves: number[] = []
    await page.route(`**/api/lobby/${snapshot.mode}/place`, route => {
      moves.push(route.request().postDataJSON().targetSlot)
      return route.fulfill({
        json: { lobby: { ...snapshot, entries, revision: snapshot.revision + 1 }, transferNotice: null },
      })
    })
    await page.evaluate(() => document.addEventListener('dragstart', event => event.preventDefault()))
    const source = page.locator('[data-slot="1"]')
    const target = page.locator(`[data-slot="${targetSlot}"]`)
    const from = await boundingBox(source.locator('.draft-setup-seat-name'))
    const to = await boundingBox(target.locator('.draft-setup-seat-name'))
    const preview = page.locator('.draft-setup-drag-preview')
    await page.mouse.move(from.x + 8, from.y + from.height / 2)
    await page.mouse.down()
    try {
      await expect(preview).toHaveCount(0)
      await page.mouse.move(from.x + 22, from.y + from.height / 2, { steps: 4 })
      await expect(preview).toContainText(player.displayName)
      const start = await boundingBox(preview)
      await page.mouse.move(to.x + 8, to.y + to.height / 2, { steps: 12 })
      await page.mouse.move(to.x + 12, to.y + to.height / 2)
      const end = await boundingBox(preview)
      expect(Math.abs(end.x - start.x - (to.x - from.x - 10))).toBeLessThan(2)
      expect(Math.abs(end.y - start.y - (to.y - from.y))).toBeLessThan(2)
      await expect(target).toHaveCSS('border-top-style', 'dashed')
    } finally {
      await page.mouse.up()
    }
    await expect.poll(() => moves).toEqual([targetSlot])
    await expect(preview).toHaveCount(0)
    await expect(target).toContainText(player.displayName)
    await expect(target).not.toHaveCSS('border-top-style', 'dashed')
  })
}

test('touch drag preview follows the finger and clears on cancellation with reduced motion', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const session = await page.context().newCDPSession(page)
  await session.send('Emulation.setTouchEmulationEnabled', { enabled: true })
  await openLobby(page, testInfo, { viewer: 'host', motion: 'reduced' })
  const source = page.locator('[data-slot="1"]')
  const target = page.locator('[data-slot="2"]')
  const preview = page.locator('.draft-setup-drag-preview')
  const from = await boundingBox(source)
  const to = await boundingBox(target)
  const x = from.x + 40
  await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y: from.y + 12 }] })
  await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: to.y + 12 }] })
  await expect(preview).toContainText(await source.locator('.draft-setup-seat-name').innerText())
  await expect(target).toHaveCSS('border-top-style', 'dashed')
  const box = await boundingBox(preview)
  expect(box.y).toBeLessThan(to.y)
  await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + 24, y: to.y + 12 }] })
  await expect.poll(async () => Math.round((await boundingBox(preview)).x - box.x)).toBe(24)
  await session.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
  await expect(preview).toHaveCount(0)
  await expect(target).not.toHaveCSS('border-top-style', 'dashed')
})

async function expectSeatIconAlignment(page: Page) {
  const offsets = await seats(page).evaluateAll(rows =>
    rows.flatMap(row => {
      const icons = row.querySelectorAll('[aria-label="Host"], [data-ready-mark], button')
      if (!icons.length) return []
      const centers = Array.from(icons, icon => {
        const box = icon.getBoundingClientRect()
        return box.x + box.width / 2
      })
      return [row.getBoundingClientRect().right - Math.max(...centers)]
    }),
  )
  expect(offsets.length).toBeGreaterThan(1)
  expect(Math.max(...offsets) - Math.min(...offsets)).toBeLessThan(0.5)
}

test('the guest sees the host crown centered above ready ticks', async ({ page }) => {
  await page.goto('/embedded-lobby?ready&viewer=member', { waitUntil: 'domcontentloaded' })
  await expect(seats(page).nth(1).getByRole('img', { name: 'Ready' })).toBeVisible()
  await expectSeatIconAlignment(page)
})

test('ready seats show the X on hover and keyboard focus', async ({ page }) => {
  await page.goto('/embedded-lobby?ready')
  const row = seats(page).nth(1)
  const tick = row.getByRole('img', { name: 'Ready' })
  const remove = row.getByRole('button', { name: /^Remove / })
  const cross = remove.locator('span')
  await expect(tick).toHaveCSS('opacity', '1')
  await expect(cross).toHaveCSS('opacity', '0')
  await expectSeatIconAlignment(page)
  await remove.hover()
  await expect(cross).toHaveCSS('opacity', '1')
  await expect(tick).toHaveCSS('opacity', '0')
  await page.mouse.move(0, 0)
  await expect(tick).toHaveCSS('opacity', '1')
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await remove.focus()
  await expect(cross).toHaveCSS('transition-duration', '0s')
  await expect(cross).toHaveCSS('opacity', '1')
  await expect(tick).toHaveCSS('opacity', '0')
})

test.describe('touch controls', () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 800 } })

  for (const viewer of ['host', 'member']) {
    test(`tapping a ready tick as a ${viewer} cannot remove a player`, async ({ page }) => {
      await page.goto(`/embedded-lobby?mode=2v2&ready&viewer=${viewer}`, { waitUntil: 'domcontentloaded' })
      const row = seats(page).nth(1)
      const tick = row.getByRole('img', { name: 'Ready' })
      const remove = row.getByRole('button', { name: viewer === 'host' ? 'Remove Nell' : 'Leave lobby' })
      const mark = await boundingBox(tick)
      expect(mark.x + mark.width).toBeLessThanOrEqual((await boundingBox(remove)).x)
      await expect(remove.locator('span')).toHaveCSS('opacity', '1')
      await expectSeatIconAlignment(page)
      await tick.tap()
      await expect(row.getByText('Nell')).toBeVisible()
      await expect(tick).toBeVisible()
    })
  }
})

for (const width of [360, 390]) {
  test(`player stats fit all three columns at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await page.goto('/embedded-lobby?mode=2v2&ready', { waitUntil: 'domcontentloaded' })
    await seats(page).first().focus()
    const card = page.getByRole('dialog', { name: /stats/i })
    await expect(card).toContainText('1240')
    await expect(card).toContainText('#7')
    await expect(card).toContainText('15-9')
    await expect(card).toContainText('Gladiator I')
    const columns = card.locator('[data-player-stats] > div')
    await expect(columns).toHaveCount(3)
    await page.evaluate(() => document.fonts.ready)
    await expect
      .poll(async () =>
        card.evaluate(el => {
          const box = el.getBoundingClientRect()
          return (
            box.left >= 0 &&
            box.right <= innerWidth &&
            box.top >= 0 &&
            box.bottom <= innerHeight &&
            Array.from(el.querySelectorAll('[data-player-stats] > div')).every(
              col => col.scrollWidth <= col.clientWidth,
            )
          )
        }),
      )
      .toBe(true)
  })

  test(`phone lobbies fit ${width}px and scroll as one page`, async ({ page }) => {
    test.setTimeout(60_000)
    await page.setViewportSize({ width, height: 800 })
    for (const [mode, count] of Object.entries({
      '1v1': 2,
      '2v2': 4,
      '3v3': 6,
      '4v4': 8,
      '5v5': 10,
      '6v6': 12,
      'ffa': 12,
    })) {
      await page.goto(`/embedded-lobby?mode=${mode}&ready`, { waitUntil: 'domcontentloaded' })
      await expect(seats(page)).toHaveCount(count)
      await expect(page.getByRole('button', { name: 'Start draft' })).toBeVisible()
      if (mode === '2v2') await expect(page.getByText(/^· [+-]\d+$/).first()).toBeVisible()
      await page.evaluate(() => document.fonts.ready)

      const layout = await page.evaluate(() => {
        const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
        const roster = box('.draft-setup-roster')
        const panels = document.querySelectorAll('.draft-setup-roster-seats, .draft-setup-config-fields')
        return {
          gap: roster.top - box('.draft-setup-heading').bottom,
          configTop: box('.draft-setup-config').top - roster.bottom,
          narrowestName: Math.min(
            ...Array.from(document.querySelectorAll('.draft-setup-seat-name'), el => el.clientWidth),
          ),
          innerScroll: Array.from(panels).some(
            el => el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth,
          ),
          overflow: Array.from(document.querySelectorAll('.draft-setup-shell, .draft-setup-shell *')).some(el => {
            const bounds = el.getBoundingClientRect()
            return bounds.right > innerWidth + 1 || bounds.left < -1
          }),
        }
      })
      expect(layout.gap, mode).toBeLessThanOrEqual(16)
      expect(layout.configTop, mode).toBeGreaterThan(0)
      expect(layout.narrowestName, mode).toBeGreaterThan(140)
      expect(layout.innerScroll, mode).toBe(false)
      expect(layout.overflow, mode).toBe(false)
    }
  })
}

test('lobby configuration labels share an edge and typography', async ({ page }, testInfo) => {
  await openLobby(page, testInfo)
  const labels = await page
    .locator('.draft-setup-config-fields')
    .locator('.civup-field-label, .draft-setup-config-label')
    .evaluateAll(elements =>
      elements.map(el => {
        const { fontSize, fontWeight, letterSpacing, textTransform } = getComputedStyle(el)
        return {
          label: el.textContent,
          x: el.getBoundingClientRect().left,
          fontSize,
          fontWeight,
          letterSpacing,
          textTransform,
        }
      }),
    )
  expect(labels.length).toBeGreaterThan(8)
  const { label: _, ...expected } = labels[0]!
  for (const { label, ...style } of labels) expect(style, label ?? undefined).toEqual(expected)
})

test('keyboard focus rings fit inside the lobby settings scroller', async ({ page }, testInfo) => {
  await openLobby(page, testInfo)
  const fields = page.locator('.draft-setup-config-fields').locator('input, button[role="combobox"]')
  expect(await fields.count()).toBeGreaterThan(3)
  const clipped = []
  for (const field of await fields.all()) {
    await field.focus()
    const bounds = await field.evaluate(el => {
      const style = getComputedStyle(el)
      const distance = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset)
      const rect = el.getBoundingClientRect()
      const scroller = el.closest<HTMLElement>('.draft-setup-config-fields')!
      const clip = scroller.getBoundingClientRect()
      return {
        label: el.getAttribute('aria-label') ?? (el as HTMLInputElement).labels?.[0]?.textContent,
        focused: el.matches(':focus-visible') && style.outlineStyle !== 'none',
        inset:
          Math.min(
            rect.left - clip.left,
            clip.left + scroller.clientWidth - rect.right,
            rect.top - clip.top,
            clip.top + scroller.clientHeight - rect.bottom,
          ) - distance,
      }
    })
    expect(bounds.focused, bounds.label ?? undefined).toBe(true)
    if (bounds.inset < -0.5) clipped.push(bounds)
  }
  expect(clipped).toEqual([])
})

test('dropdown highlights, selects, and dismisses outside', async ({ page }, testInfo) => {
  await openLobby(page, testInfo)
  const trigger = minRank(page)
  const dropdown = page.getByRole('listbox', { name: 'Minimum matchmaking rank' })
  await trigger.click()
  await expect(dropdown).toBeVisible()
  const option = dropdown.getByRole('option', { name: 'Gladiator' })
  await expect(option).toBeVisible()
  const before = await option.evaluate(el => getComputedStyle(el).backgroundColor)
  await option.hover()
  await expect(option).toHaveAttribute('data-active', 'true')
  await expect.poll(() => option.evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe(before)
  const saved = page.waitForResponse(
    response => response.url().endsWith('/config') && response.request().method() === 'POST',
  )
  await option.click()
  await expect(dropdown).toHaveCount(0)
  expect((await saved).ok()).toBe(true)
  await expect(trigger).toContainText('Gladiator')
  await trigger.click()
  await expect(dropdown).toBeVisible()
  await page.getByText('Config', { exact: true }).click()
  await expect(dropdown).toHaveCount(0)
})

async function tag(nodes: Locator, stamp: string) {
  return nodes.evaluateAll(
    (elements, key) =>
      elements.map((element, index) => {
        Reflect.set(element, key, index)
        return index
      }),
    stamp,
  )
}

function tags(nodes: Locator, stamp: string) {
  return nodes.evaluateAll((elements, key) => elements.map(element => Reflect.get(element, key)), stamp)
}

test('an open dropdown keeps its DOM node through saves and visibility refreshes', async ({ page }, testInfo) => {
  const lobby = await openLobby(page, testInfo)
  const popup = page.getByRole('listbox', { name: 'Minimum matchmaking rank' })
  const stamp = 'activityTestIdentity'
  const openAndTag = async () => {
    if (!(await popup.isVisible())) await minRank(page).click()
    await expect(popup).toBeVisible()
    await tag(popup, stamp)
  }
  const samePopup = async () => {
    const values = await tags(popup, stamp)
    return values.length === 1 && values[0] === 0
  }
  await openAndTag()
  lobby.publishSnapshot('Cy after remote save', 'tier3')
  await lobby.refresh()
  await expect(minRank(page)).toContainText('Gladiator')
  const afterSave = await samePopup()
  await openAndTag()
  lobby.publishSnapshot('Cy after focus')
  await changeVisibility(page)
  await expect(page.getByText('Cy after focus', { exact: true })).toBeVisible()
  const afterFocus = await samePopup()
  expect({ afterSave, afterFocus }).toEqual({ afterSave: true, afterFocus: true })
})

test('seats and buttons keep their DOM identity through snapshot and visibility changes', async ({
  page,
}, testInfo) => {
  const lobby = await openLobby(page, testInfo)
  const stamp = 'activityTestIdentity'
  const buttons = [overview(page), steam(page)]
  await Promise.all(buttons.map(button => tag(button, stamp)))
  const stampLobby = async () => ({
    seats: await tag(seats(page), stamp),
    rank: await tag(minRank(page), stamp),
  })
  const lobbyTags = async () => ({
    seats: await tags(seats(page), stamp),
    rank: await tags(minRank(page), stamp),
  })
  const expected = await stampLobby()
  const checkButtons = async () => {
    for (const button of buttons) expect(await tags(button, stamp), `${button}`).toEqual([0])
  }
  lobby.publishSnapshot('Cy after snapshot')
  await lobby.refresh()
  await expect(page.getByText('Cy after snapshot', { exact: true })).toBeVisible()
  await checkButtons()
  const afterSnapshot = await lobbyTags()
  await stampLobby()
  lobby.publishSnapshot('Cy after focus')
  await changeVisibility(page)
  await expect(page.getByText('Cy after focus', { exact: true })).toBeVisible()
  await checkButtons()
  const afterFocus = await lobbyTags()
  expect({ afterSnapshot, afterFocus }).toEqual({ afterSnapshot: expected, afterFocus: expected })
})

test('snapshot does not change the styling of a hovered corner button', async ({ page }, testInfo) => {
  const lobby = await openLobby(page, testInfo)
  const button = overview(page)
  const style = () =>
    button.evaluate(el => {
      const { backgroundColor, borderColor, color, opacity } = getComputedStyle(el)
      return { hovered: el.matches(':hover'), backgroundColor, borderColor, color, opacity }
    })
  const idle = await style()
  await button.hover()
  await animationFrames(page)
  await button.evaluate(async el => {
    await Promise.allSettled(el.getAnimations().map(animation => animation.finished))
  })
  const hovered = await style()
  expect(hovered.hovered).toBe(true)
  expect(hovered.backgroundColor).not.toBe(idle.backgroundColor)
  lobby.publishSnapshot('Cy after snapshot')
  await lobby.refresh()
  await expect(page.getByText('Cy after snapshot', { exact: true })).toBeVisible()
  await animationFrames(page)
  expect(await style()).toEqual(hovered)
})

for (const width of [1360, 390]) {
  test(`draft slots show names and keep scouting stats on cards at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 })
    await openDraft(page, { phase: 'pick' })
    const names = page.locator('.cu-hover-anchor')
    const ada = names.filter({ hasText: 'Ada' })
    const nell = names.filter({ hasText: 'Nell' })
    await expect(ada).toHaveText('Ada')
    await expect(nell).toHaveText('Nell')

    if (width === 1360) {
      await ada.hover()
      const card = page.getByRole('tooltip').locator('.cu-scout-card')
      await expect(card).toContainText('Elite')
      await expect(card).toContainText('26W 16L')
      await nell.hover()
      await expect(card).toContainText('No games in this mode this season')
    } else {
      await page.goto('/scouting/players/squad', { waitUntil: 'domcontentloaded' })
      const cards = page.locator('.cu-scout-roster .cu-scout-card')
      await expect(cards.filter({ hasText: 'Ada' })).toContainText('26W 16L')
      await expect(cards.filter({ hasText: 'Nell' })).toContainText('No games in this mode this season')
    }
  })
}

test('ongoing draft animations keep their identities and start times through visibility changes', async ({ page }) => {
  await openDraft(page, { turn: 'mine', motion: 'full' })
  await expect
    .poll(() =>
      page.evaluate(() =>
        document
          .getAnimations()
          .some(animation => animation.effect?.getComputedTiming().endTime === Infinity && animation.startTime != null),
      ),
    )
    .toBe(true)
  // Finite animations may legitimately finish while the window is hidden.
  const before = await page.evaluateHandle(() =>
    document.getAnimations().map(animation => ({
      animation,
      startTime: animation.startTime,
      ongoing: animation.effect?.getComputedTiming().endTime === Infinity,
    })),
  )
  await changeVisibility(page)
  const restarts = await before.evaluate(animations => {
    const current = document.getAnimations()
    return {
      missing: animations.filter(({ animation, ongoing }) => ongoing && !current.includes(animation)).length,
      restarted: current.filter(
        animation =>
          !animations.some(previous => previous.animation === animation && previous.startTime === animation.startTime),
      ).length,
    }
  })
  expect(restarts).toEqual({ missing: 0, restarted: 0 })
})

test('the locally picked portrait has the same opacity and filter as server-confirmed picks', async ({ page }) => {
  await openDraft(page, { turn: 'picked', motion: 'full' })
  const portraits = page.locator('img[src*="/leaders-full/"]')
  const ownPortrait = portraits.and(page.getByRole('img', { name: 'Simón Bolívar', exact: true }))
  await expect(ownPortrait).toBeVisible()
  expect(await portraits.count()).toBeGreaterThan(2)
  await portraits.evaluateAll(async images => {
    await Promise.all(images.map(image => (image as HTMLImageElement).decode()))
  })
  await animationFrames(page)
  await portraits.evaluateAll(async images => {
    await Promise.allSettled(images.flatMap(image => image.getAnimations().map(animation => animation.finished)))
  })
  const properties = await portraits.evaluateAll(images =>
    images.map(image => {
      const style = getComputedStyle(image)
      const container = getComputedStyle(image.parentElement!)
      return {
        leader: (image as HTMLImageElement).alt,
        opacity: style.opacity,
        filter: style.filter,
        parentOpacity: container.opacity,
        parentFilter: container.filter,
      }
    }),
  )
  const { leader: _, ...ownStyle } = properties.find(portrait => portrait.leader === 'Simón Bolívar')!
  for (const { leader, ...style } of properties) expect(style, leader).toEqual(ownStyle)
})

test('draft timer continues moving frame by frame with animations off', async ({ page }) => {
  await openDraft(page, { phase: 'pick', motion: 'reduced' })
  await expect(page.locator('html')).toHaveAttribute('data-motion', 'reduced')
  const frames = await page.getByTestId('draft-timer-line').evaluate(
    el =>
      new Promise<{ time: number; width: number }[]>(resolve => {
        const samples: { time: number; width: number }[] = []
        function frame(time: number) {
          samples.push({ time, width: el.getBoundingClientRect().width })
          if (time - samples[0]!.time < 500) requestAnimationFrame(frame)
          else resolve(samples)
        }
        requestAnimationFrame(frame)
      }),
  )
  const shrink = frames[0]!.width - frames.at(-1)!.width
  expect(shrink).toBeGreaterThan(1)
  expect(new Set(frames.map(frame => frame.width)).size).toBeGreaterThan(8)
  for (let index = 1; index < frames.length; index += 1) {
    const delta = frames[index - 1]!.width - frames[index]!.width
    const elapsed = frames[index]!.time - frames[index - 1]!.time
    expect(delta).toBeGreaterThanOrEqual(0)
    // At 60 Hz a normal frame is well under 1 px. Allow a slower frame to cover elapsed time.
    expect(delta).toBeLessThan(Math.max(1.25, (shrink * elapsed) / 500 + 0.5))
  }
})

async function recordSeatAnimations(page: Page) {
  await page.addInitScript(() => {
    const animate = Element.prototype.animate
    const animatedSeats: number[] = []
    Reflect.set(window, 'activityAnimatedSeats', animatedSeats)
    Element.prototype.animate = function (keyframes, options) {
      const target = this.closest<HTMLElement>('[data-slot]')
      const animation = animate.call(this, keyframes, options)
      if (target && animation.playState !== 'idle') animatedSeats.push(Number(target.dataset.slot))
      return animation
    }
  })
}

for (const motion of ['full', 'reduced']) {
  test(`shuffling and balancing play seat motion only when enabled (${motion})`, async ({ page }, testInfo) => {
    await recordSeatAnimations(page)
    const lobby = await openLobby(page, testInfo, { motion })
    for (const [name, firstSlot] of [
      ['Shuffle players', 0],
      ['Auto-balance teams', 1],
    ] as const) {
      const seat = page.locator(`[data-slot="${firstSlot}"]`)
      const before = await seat.textContent()
      const arranged = page.waitForResponse(response => response.url().endsWith('/arrange'))
      await page.getByRole('button', { name, exact: true }).click()
      expect((await arranged).ok()).toBe(true)
      await lobby.refresh()
      await expect(seat).not.toHaveText(before ?? '')
      await animationFrames(page)
      const animated = await page.evaluate(() => Reflect.get(window, 'activityAnimatedSeats') as number[])
      if (motion === 'full') expect(animated).toEqual(expect.arrayContaining([firstSlot, 4]))
      else expect(animated).toEqual([])
      await page.evaluate(() => {
        ;(Reflect.get(window, 'activityAnimatedSeats') as number[]).length = 0
      })
    }
  })
}

test('initial hover waits for the tooltip delay and switching triggers shows only one tooltip', async ({
  page,
}, testInfo) => {
  await openLobby(page, testInfo)
  const observed = await page.evaluateHandle(() => {
    let start = 0
    let firstDelay = Infinity
    let maximum = 0
    const countVisible = () => {
      const visible = [...document.querySelectorAll('[role="tooltip"]')].filter(
        el => getComputedStyle(el).visibility === 'visible',
      ).length
      maximum = Math.max(maximum, visible)
      if (visible && start && firstDelay === Infinity) firstDelay = performance.now() - start
    }
    document.addEventListener(
      'pointerover',
      () => {
        start = performance.now()
      },
      { once: true },
    )
    const observer = new MutationObserver(countVisible)
    observer.observe(document.body, { childList: true, subtree: true, attributes: true })
    return () => {
      observer.disconnect()
      return { firstDelay, maximum }
    }
  })
  await overview(page).hover()
  const tooltips = page.getByRole('tooltip')
  await expect(tooltips).toHaveCount(1)
  await expect(tooltips).toHaveText('Lobby overview')
  await steam(page).hover()
  await expect(tooltips).toHaveCount(1)
  await expect(tooltips).toContainText('Steam')
  const result = await observed.evaluate(read => read())
  expect(result.maximum).toBe(1)
  expect(result.firstDelay).toBeGreaterThanOrEqual(490)
  await page.keyboard.press('Escape')
  await expect(tooltips).toHaveCount(0)
})
