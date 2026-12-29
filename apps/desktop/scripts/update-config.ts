export function updateConfig(value: unknown): { endpoint: string; publicKey: string } {
  if (value === undefined) return { endpoint: '', publicKey: '' }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid updater configuration.')
  const { endpoint, publicKey } = value as Record<string, unknown>
  if (typeof endpoint !== 'string' || typeof publicKey !== 'string')
    throw new Error('Set both updater endpoint and publicKey.')
  const url = new URL(endpoint)
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.search || endpoint.length > 2048)
    throw new Error('Use an HTTPS updater endpoint without credentials, query, or fragment.')
  // Tauri public keys are base64-encoded minisign public key files, not private signing keys.
  const decoded = Buffer.from(publicKey, 'base64').toString('utf8').trim().split(/\r?\n/)
  const packet = Buffer.from(decoded[1] ?? '', 'base64')
  if (
    publicKey.length > 1024 ||
    /\s/.test(publicKey) ||
    decoded.length !== 2 ||
    !decoded[0]?.startsWith('untrusted comment:') ||
    packet.length !== 42 ||
    packet.subarray(0, 2).toString() !== 'Ed'
  )
    throw new Error('Use a Tauri updater public key.')
  return { endpoint: url.href, publicKey }
}
