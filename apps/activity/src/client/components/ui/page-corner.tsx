import { cn } from '~/client/lib/css'

// A .tsx file so UnoCSS, which skips plain .ts files, generates these classes.

/**
 * The place for a page's corner buttons: the Steam lobby button at the start and the lobby overview button at the
 * end. Every page uses the same place, so a button can be clicked again without moving the cursor after the page
 * changes. Mobile layouts leave room for Discord's own controls at the top.
 */
export function pageCornerClass(side: 'start' | 'end', mobile: boolean): string {
  return cn(
    'absolute z-20',
    mobile ? 'top-12' : 'top-4',
    side === 'end' ? (mobile ? 'right-4' : 'right-6') : mobile ? 'left-4' : 'left-6',
  )
}
