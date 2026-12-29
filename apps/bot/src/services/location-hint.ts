const LOCATION_HINTS = new Set<string>(['wnam', 'enam', 'sam', 'weur', 'eeur', 'apac', 'oc', 'afr', 'me'])

/** A valid Durable Object location hint from the deployment settings, or undefined. */
export function parseLocationHint(value: string | undefined): DurableObjectLocationHint | undefined {
  const hint = value?.trim().toLowerCase()
  return hint && LOCATION_HINTS.has(hint) ? (hint as DurableObjectLocationHint) : undefined
}

/** A hint only places an object the first time it is contacted, so every way of reaching a session passes it. */
export function withSessionLocationHint<
  E extends { SessionDO?: DurableObjectNamespace; SESSION_LOCATION_HINT?: string },
>(env: E): E {
  const namespace = env.SessionDO
  const locationHint = parseLocationHint(env.SESSION_LOCATION_HINT)
  if (!namespace || !locationHint) return env
  return {
    ...env,
    SessionDO: {
      idFromName: (name: string) => namespace.idFromName(name),
      get: (id: DurableObjectId) => namespace.get(id, { locationHint }),
    } as unknown as DurableObjectNamespace,
  }
}
