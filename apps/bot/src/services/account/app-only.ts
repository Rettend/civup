import type { Env } from '../../env.ts'
import { getSessionTokenFromRequest } from '@rttnd/gau/core'

const uploadPath =
  /^\/api\/(?:uploads\/autosaves\/(?:init|[^/]+\/(?:complete|parts\/\d+))|external-games(?:\/[^/]+\/uploads)?|games\/[^/]+\/attempts\/[^/]+\/(?:uploads|analysis))$/

/** Only an explicit 'false' opens sign-in to websites. */
export function isAppOnly(env: { ACCOUNT_APP_ONLY?: string }): boolean {
  return env.ACCOUNT_APP_ONLY !== 'false'
}

/** Website sign-in and session cookies are turned away. Provider callbacks finish flows only the app can start. */
export function isAppAccountRequest(request: Request, desktopCallback: string | null): boolean {
  const url = new URL(request.url)
  const path = url.pathname.slice('/api/account'.length)
  if (/^\/callback\/(discord|steam)$/.test(path)) return true
  if (path === '/discord') return desktopCallback !== null && url.searchParams.get('redirectTo') === desktopCallback
  if (path === '/link/steam' && url.searchParams.has('link_code')) return true
  const { source } = getSessionTokenFromRequest(request)
  return source === 'bearer' || (path === '/token' && source === undefined)
}

/** Null when the app may make this request. Takes the path the router matched, not the raw URL. */
export function appRequestRefusal(
  method: string,
  path: string,
  env: Env['Bindings'],
): { message: string; status: number; code?: string } | null {
  if (method !== 'POST' && method !== 'PUT') return null
  if (
    env.APP_GAME_DETAILS_ENABLED === 'true' &&
    method === 'POST' &&
    /^\/api\/games\/[^/]+\/attempts\/[^/]+\/analysis$/.test(path)
  )
    return null
  if (env.APP_UPLOADS_DISABLED !== 'false' && uploadPath.test(path))
    return { message: "Saved games can't be uploaded here yet.", status: 413, code: 'uploads_disabled' }
  if (isAppOnly(env) && path === '/api/moderation/activity-features')
    return { message: 'This setting cannot be changed from the app.', status: 403 }
  if (isAppOnly(env) && /^\/api\/sessions\/[^/]+\/voice\/venue$/.test(path))
    return { message: "Voice rooms can't be changed in the app yet.", status: 403 }
  return null
}
