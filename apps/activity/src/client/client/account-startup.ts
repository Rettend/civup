import { initializeAccount } from './account'

let initialization: Promise<void> | null = null
let cleanup: (() => void) | undefined
let generation = 0

export function isPublicEntry(pathname: string): boolean {
  return /^\/(?:history|players|leaders(?:\/[^/]+)?|p\/[^/]+(?:\/(?:matches|leaders)|\/leaders\/[^/]+)?|match\/[^/]+(?:\/[^/]+)?|games\/[^/]+)\/?$/.test(
    pathname,
  )
}

/** Restore an existing session once; this never starts OAuth. */
export function ensureAccountInitialized(): Promise<void> {
  if (!initialization) {
    const current = generation
    initialization = initializeAccount()
      .then(dispose => {
        if (current === generation) cleanup = dispose
        else dispose()
      })
      .catch(error => {
        if (current === generation) initialization = null
        throw error
      })
  }
  return initialization
}

export function initializeAccountForEntry(pathname: string, embedded: boolean): Promise<void> {
  return embedded || isPublicEntry(pathname) ? Promise.resolve() : ensureAccountInitialized()
}

export function disposeAccountStartup(): void {
  generation++
  cleanup?.()
  cleanup = undefined
  initialization = null
}
