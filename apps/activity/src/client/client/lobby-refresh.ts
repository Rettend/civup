import type { GameMode } from '@civup/game'
import { createEffect, createSignal, onSettled } from 'solid-js'
import { useMatches } from './MatchProvider'

export const LOBBY_REFRESH_MS = 15_000

/** Loads the open lobbies and keeps them current while the page is on screen. */
export function useOpenLobbies(mode: () => GameMode | undefined = () => undefined, running = false) {
  const matches = useMatches()
  const [visible, setVisible] = createSignal(document.visibilityState !== 'hidden')
  onSettled(() => {
    const change = () => setVisible(document.visibilityState !== 'hidden')
    document.addEventListener('visibilitychange', change)
    return () => document.removeEventListener('visibilitychange', change)
  })
  createEffect(
    () => ({ user: matches.user(), mode: mode(), visible: visible() }),
    ({ user, mode: wanted, visible: isVisible }) => {
      if (!user || !isVisible) return
      void matches.discover(wanted, { running })
      const timer = setInterval(() => void matches.refreshLobbies(wanted, running), LOBBY_REFRESH_MS)
      return () => clearInterval(timer)
    },
  )
}
