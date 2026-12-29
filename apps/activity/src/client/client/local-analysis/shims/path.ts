export function join(...parts: string[]): string {
  const joined = parts.filter(part => part.length > 0).join('/')
  return joined.replace(/[\\/]+/g, '/') || '.'
}
