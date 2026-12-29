import type { RecordingJournalLock } from '../src/client/client/game-recording-setup'

/** Shared, bounded test coordinator. Production uses navigator.locks, never this promise queue. */
export function createTestRecordingJournalLock() {
  let tail = Promise.resolve()
  let gate = Promise.resolve()
  let queued = 0
  let held = false
  const names: string[] = []
  const lock: RecordingJournalLock = {
    request(name, work) {
      if (queued >= 64) return Promise.reject(new Error('Synthetic lock queue full'))
      queued++
      names.push(name)
      const previous = tail
      const blocked = gate
      let release!: () => void
      tail = new Promise<void>(resolve => {
        release = resolve
      })
      return (async () => {
        await previous
        await blocked
        held = true
        try {
          return work()
        } finally {
          held = false
          queued--
          release()
        }
      })()
    },
  }
  return {
    lock,
    names,
    held: () => held,
    pause() {
      let release!: () => void
      gate = new Promise<void>(resolve => {
        release = resolve
      })
      return () => {
        release()
        gate = Promise.resolve()
      }
    },
  }
}

/** Exercise the production adapter's real LockManager.request call without launching a browser. */
export function installTestRecordingWebLocks() {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, 'locks')
  const shared = createTestRecordingJournalLock()
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (name: string, options: { mode: string }, work: () => unknown) => {
        if (options.mode !== 'exclusive') throw new Error('Expected an exclusive origin-wide lock')
        return shared.lock.request(name, work)
      },
    },
  })
  return {
    ...shared,
    restore() {
      if (descriptor) Object.defineProperty(navigator, 'locks', descriptor)
      else Reflect.deleteProperty(navigator, 'locks')
    },
  }
}
