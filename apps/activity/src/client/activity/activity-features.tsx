import type { ParentProps } from 'solid-js'
import { createContext, createSignal, onSettled, useContext } from 'solid-js'
import { api } from '@civup/utils'
import { isDesktop } from '../platform/desktop-platform'

const ActivityFeaturesContext = createContext<() => boolean | undefined>(() => false)
const ActivityFeaturesRefreshContext = createContext<() => void>(() => {})

/** Undefined during the initial read, so a client page won't briefly mount before redirecting. */
export function useActivityFeatures() {
  return useContext(ActivityFeaturesContext)
}

/** Reads the features switch again. The Activity calls it when someone uses it again, with the same throttle. */
export function useActivityFeaturesRefresh() {
  return useContext(ActivityFeaturesRefreshContext)
}

export function ActivityFeaturesProvider(props: ParentProps) {
  const [enabled, setEnabled] = createSignal<boolean>()
  let active = true
  let inFlight = false
  const refresh = async () => {
    // The Discord Activity and the website follow the switch; the desktop app does not read it.
    if (!active || inFlight || isDesktop()) return
    inFlight = true
    try {
      const settings = await api.get<{ enabled: boolean }>('/api/public/activity-features', {
        credentials: 'omit',
        signal: AbortSignal.timeout(5_000),
      })
      if (active) setEnabled(settings.enabled === true)
    } catch {
      if (active) setEnabled(previous => previous ?? false)
    } finally {
      inFlight = false
    }
  }
  onSettled(() => {
    void refresh()
    return () => {
      active = false
    }
  })

  return (
    <ActivityFeaturesContext value={enabled}>
      <ActivityFeaturesRefreshContext value={() => void refresh()}>{props.children}</ActivityFeaturesRefreshContext>
    </ActivityFeaturesContext>
  )
}
