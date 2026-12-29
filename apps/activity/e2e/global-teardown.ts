import { stopOrphanedTestEdges } from './edge-cleanup'

/** Stops any Edge whose test worker was killed before it could close its browser. */
export default function globalTeardown() {
  const { stopped } = stopOrphanedTestEdges()
  if (stopped) console.warn(`Stopped ${stopped} test Edge processes whose test worker had already exited.`)
}
