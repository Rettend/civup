const RELOADS_KEY = 'civup.chunk-reloads'
const REFERRER_KEY = 'civup.chunk-reload-referrer'
const RELOAD_DELAYS_MS = [0, 3_000, 10_000]
/** Failures further apart than this are separate problems, such as two deploys during one long visit. */
const RELOAD_WINDOW_MS = 60_000

let pageKept = false
let reloadScheduled = false

/** Discord accepts one connection per frame, so a page that has opened it can't reload. */
export function keepCurrentPage(): void {
  pageKept = true
}

/** Loads code the page can't work without, reloading to pick up the current deploy when that fails. */
export function loadChunk<T>(load: () => Promise<T>): Promise<T> {
  return load().catch((error: unknown) => {
    if (!scheduleReload()) throw error
    console.error(error)
    return new Promise<never>(() => {})
  })
}

function scheduleReload(): boolean {
  if (pageKept) return false
  if (reloadScheduled) return true
  try {
    const [count = 0, last = 0] = (sessionStorage.getItem(RELOADS_KEY) ?? '').split(' ').map(Number)
    const attempt = Date.now() - last < RELOAD_WINDOW_MS ? count : 0
    const delay = RELOAD_DELAYS_MS[attempt]
    if (delay === undefined) return false
    sessionStorage.setItem(RELOADS_KEY, `${attempt + 1} ${Date.now() + delay}`)
    reloadScheduled = true
    setTimeout(reload, delay)
    return true
  } catch {
    return false
  }
}

export function reload() {
  // After a reload the browser names this page as its own referrer, which the Discord SDK would send its messages to.
  try {
    sessionStorage.setItem(REFERRER_KEY, document.referrer)
  } catch {
    /* Retrying still works outside Discord without storage. */
  }
  window.location.reload()
}

export function restoreReferrer(): void {
  try {
    const referrer = sessionStorage.getItem(REFERRER_KEY)
    if (referrer === null) return
    sessionStorage.removeItem(REFERRER_KEY)
    Object.defineProperty(document, 'referrer', { configurable: true, get: () => referrer })
  } catch {
    /* No reload is scheduled without storage. */
  }
}
