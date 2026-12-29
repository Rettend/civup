export function nativeMatchPath(value: string): string | null {
  if (!/^civup:\/\/match\/[a-z0-9_-]{1,128}$/i.test(value)) return null
  try {
    const url = new URL(value)
    if (
      url.protocol !== 'civup:' ||
      url.hostname !== 'match' ||
      url.username ||
      url.password ||
      url.port ||
      url.search ||
      url.hash
    )
      return null
    const id = url.pathname.slice(1)
    return /^[a-z0-9_-]{1,128}$/i.test(id) ? `/match/${encodeURIComponent(id)}` : null
  } catch {
    return null
  }
}
