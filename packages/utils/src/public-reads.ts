const statistics =
  /^\/api\/public\/statistics\/(?:matches(?:\/[A-Za-z0-9_-]{1,128})?|players(?:\/\d{1,20}(?:\/leaders\/[A-Za-z0-9_-]{1,128}|\/rating-history|\/matchups)?)?|search\/players|leaderboards\/[a-z-]{1,16}|leaders(?:\/[A-Za-z0-9_-]{1,128})?)$/
const games =
  /^\/api\/public\/(?:games|external-games)\/[A-Za-z0-9_-]{1,128}\/(analysis|files)(?:\/([A-Za-z0-9_-]{1,128}))?$/

export function publicReadRoute(
  path: string,
): 'statistics' | 'analysis' | 'files' | 'download' | 'activity-features' | null {
  if (path === '/api/public/activity-features') return 'activity-features'
  if (statistics.test(path) || /^\/api\/public\/statistics\/benchmarks\/LEADER_[A-Z0-9_]{1,120}$/.test(path))
    return 'statistics'
  const game = games.exec(path)
  if (!game || (game[1] === 'analysis' && game[2])) return null
  return game[2] ? 'download' : game[1] === 'analysis' ? 'analysis' : 'files'
}

export function isPublicReadRequest(request: Request): boolean {
  return (
    (request.method === 'GET' || request.method === 'HEAD') && publicReadRoute(new URL(request.url).pathname) !== null
  )
}
