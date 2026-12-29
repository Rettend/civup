import type { RouterHistory } from '@solidjs/router'
import { browserHistory } from '@solidjs/router'
import { createSignal } from 'solid-js'

interface NavigationEntry {
  session: string
  index: number
}
const stateKey = '__civupNavigation'
const storageKey = (session: string) => `civup:navigation:${session}`

function readEntry(value: unknown): NavigationEntry | null {
  if (!value || typeof value !== 'object') return null
  const entry = Reflect.get(value, stateKey)
  return entry && typeof entry.session === 'string' && Number.isSafeInteger(entry.index) && entry.index >= 0
    ? entry
    : null
}

export function createClientNavigationHistory(base: RouterHistory = browserHistory()) {
  // Router adapters initialize within the router's owned setup scope.
  const [available, setAvailable] = createSignal({ back: false, forward: false }, { ownedWrite: true })
  let session: string | undefined
  let index = 0
  let last = 0
  const save = () => {
    try {
      sessionStorage.setItem(storageKey(session!), String(last))
    } catch {
      /* Navigation still works without storage. */
    }
  }
  const update = () => {
    let entry = readEntry(window.history.state)
    if (!entry || entry.session !== session) {
      session = entry?.session ?? crypto.randomUUID()
      index = entry?.index ?? 0
      let stored: number | undefined
      try {
        const value = sessionStorage.getItem(storageKey(session))
        if (value !== null) stored = Number(value)
      } catch {
        /* Storage is optional. */
      }
      last = stored !== undefined && Number.isSafeInteger(stored) ? Math.max(index, stored) : index
      entry = { session, index }
      window.history.replaceState({ ...window.history.state, [stateKey]: entry }, '')
    } else {
      index = entry.index
    }
    setAvailable({ back: index > 0, forward: index < last })
  }
  const history: RouterHistory = {
    get: base.get,
    utils: base.utils,
    set(next) {
      if (!session) update()
      const nextIndex = next.replace ? index : index + 1
      const state = next.state && typeof next.state === 'object' ? next.state : {}
      base.set({ ...next, state: { ...state, [stateKey]: { session, index: nextIndex } } })
      index = nextIndex
      if (!next.replace) last = index
      save()
      update()
    },
    init(notify) {
      update()
      return (
        base.init?.(next => {
          update()
          notify(next)
        }) ?? (() => {})
      )
    },
  }
  return {
    history,
    available,
    back: () => {
      if (available().back) base.utils?.go?.(-1)
    },
    forward: () => {
      if (available().forward) base.utils?.go?.(1)
    },
  }
}

export const clientNavigation = createClientNavigationHistory()
