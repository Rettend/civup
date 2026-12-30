import { createSignal } from 'solid-js'

/** Newer parts of the server, which an older one doesn't have. */
export type ServerFeature = 'leader-tiers' | 'leader-detail' | 'matchups' | 'benchmarks' | 'match-votes'

const known = new Map<ServerFeature, boolean>()
const [revision, setRevision] = createSignal(0)

/** What this session has seen of the server; undefined until a request has told. */
export function serverHas(feature: ServerFeature) {
  revision()
  return known.get(feature)
}

export function rememberServer(feature: ServerFeature, has: boolean) {
  if (known.get(feature) === has) return
  known.set(feature, has)
  setRevision(value => value + 1)
}

export function forgetServer() {
  known.clear()
  setRevision(value => value + 1)
}
