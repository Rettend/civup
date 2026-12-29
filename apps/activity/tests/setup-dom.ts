import { cleanup, configure } from '@solidjs/testing-library'
import { afterEach, beforeEach, vi } from 'vitest'
import { loadLanguage } from '../src/client/client/i18n'

Object.assign(globalThis, { __ASSET_REVISION_MAP__: {} })

// Keep request-host transport selection identical to the Worker tests on Bun.
vi.stubEnv('DEV', false)

await loadLanguage('en')

// Pages load on demand, which can take over a second when the whole suite runs.
configure({ asyncUtilTimeout: 5000 })

const rejectUnexpectedFetch: typeof fetch = async input => {
  throw new Error(`Unexpected network request in Activity test: ${String(input)}`)
}
vi.stubGlobal('fetch', rejectUnexpectedFetch)
beforeEach(() => vi.stubGlobal('fetch', rejectUnexpectedFetch))

afterEach(() => {
  cleanup()
  document.body.replaceChildren()
  localStorage.clear()
  sessionStorage.clear()
  vi.useRealTimers()
})
