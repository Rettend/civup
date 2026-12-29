export interface LobbyRequestTask {
  /** True once a newer request with the same key was queued, so this answer no longer matters to the player. */
  superseded: () => boolean
}

function startNow<T>(start: () => Promise<T>): Promise<T> {
  try {
    return start()
  } catch (error) {
    return Promise.reject(error)
  }
}

/**
 * Sends lobby changes one at a time, in the order the player made them.
 *
 * The server checks each change against the lobby it read when the change arrived, so two changes sent together can
 * race and finish in either order. Sending them one at a time keeps the last click last. A queued request is skipped
 * when a newer one with the same key arrives, so quick seat clicks only send the seat the player chose last.
 */
export function createLobbyRequestLane() {
  let tail: Promise<unknown> = Promise.resolve()
  let nextId = 0
  const latestByKey = new Map<string, number>()
  /** Requests started or queued that have not finished yet. */
  let waiting = 0

  const enqueue = <T>(start: () => Promise<T>): Promise<T> => {
    // An idle lane sends at once, so a single change leaves as soon as it would without the lane.
    const result = waiting === 0 ? startNow(start) : tail.then(start)
    waiting += 1
    const done = () => {
      waiting -= 1
    }
    tail = result.then(done, done)
    return result
  }

  return {
    /** Runs a request after every earlier one has finished. */
    queue<T>(request: () => Promise<T>): Promise<T> {
      return enqueue(request)
    },
    /**
     * Runs a request after every earlier one has finished, unless a newer request with the same key is queued
     * before it starts. A skipped request resolves to undefined without being sent.
     */
    replace<T>(key: string, request: (task: LobbyRequestTask) => Promise<T>): Promise<T | undefined> {
      const id = ++nextId
      latestByKey.set(key, id)
      const superseded = () => latestByKey.get(key) !== id
      return enqueue(async () => {
        try {
          return superseded() ? undefined : await request({ superseded })
        } finally {
          if (latestByKey.get(key) === id) latestByKey.delete(key)
        }
      })
    },
  }
}
