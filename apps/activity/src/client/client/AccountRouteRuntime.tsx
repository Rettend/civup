import { useLocation } from '@solidjs/router'
import { createEffect } from 'solid-js'
import { isEmbedded } from '../platform/desktop-platform'
import { initializeAccountForEntry } from './account-startup'

export function AccountRouteRuntime() {
  const location = useLocation()
  createEffect(
    () => location.pathname,
    pathname => {
      void initializeAccountForEntry(pathname, isEmbedded()).catch(error =>
        console.error('Account setup failed', error),
      )
    },
  )
  return null
}
