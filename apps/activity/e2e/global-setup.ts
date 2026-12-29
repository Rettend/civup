import { stopOrphanedTestEdges } from './edge-cleanup'

/** Clears Edge processes and profiles left behind by an earlier run that was killed. */
export default function globalSetup() {
  const { stopped, profilesRemoved } = stopOrphanedTestEdges()
  if (stopped || profilesRemoved)
    console.warn(`Stopped ${stopped} leftover test Edge processes and removed ${profilesRemoved} old profiles.`)
}
