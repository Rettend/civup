import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const reload = vi.fn()
const missing = () => Promise.reject(new Error('Failed to fetch dynamically imported module'))

/** A reload starts the page again, so each load of the module is a new page. */
async function openPage() {
  vi.resetModules()
  return await import('../src/client/lib/load-chunk')
}

beforeEach(() => {
  vi.useFakeTimers()
  sessionStorage.clear()
  vi.spyOn(window.location, 'reload').mockImplementation(reload)
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  reload.mockReset()
  Reflect.deleteProperty(document, 'referrer')
})

test('reloads three times with growing delays, then gives up', async () => {
  for (const [count, delay] of [0, 3_000, 10_000].entries()) {
    const page = await openPage()
    void page.loadChunk(missing)
    void page.loadChunk(missing)
    await vi.advanceTimersByTimeAsync(delay)
    expect(reload).toHaveBeenCalledTimes(count + 1)
  }
  await expect((await openPage()).loadChunk(missing)).rejects.toThrow('dynamically imported')

  await vi.advanceTimersByTimeAsync(61_000)
  void (await openPage()).loadChunk(missing)
  await vi.advanceTimersByTimeAsync(0)
  expect(reload).toHaveBeenCalledTimes(4)
})

test('never reloads a page that has connected to Discord', async () => {
  const page = await openPage()
  page.keepCurrentPage()
  await expect(page.loadChunk(missing)).rejects.toThrow('dynamically imported')
  await vi.runAllTimersAsync()
  expect(reload).not.toHaveBeenCalled()
})

test('gives the reloaded page the referrer it was first opened from', async () => {
  const referrer = vi.spyOn(document, 'referrer', 'get').mockReturnValue('https://discord.example/')
  void (await openPage()).loadChunk(missing)
  await vi.advanceTimersByTimeAsync(0)
  referrer.mockReturnValue('https://activity.example/')

  ;(await openPage()).restoreReferrer()
  expect(document.referrer).toBe('https://discord.example/')
})
