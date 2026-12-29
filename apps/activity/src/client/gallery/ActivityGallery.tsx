import type { ActivityControllerContextValue, ActivityState } from '../activity/activity-context'
import type { LobbySnapshot } from '../stores'
import type { ParentProps } from 'solid-js'
import { useNavigate, useSearchParams } from '@solidjs/router'
import { createSignal, onSettled } from 'solid-js'
import { ActivityControllerContext } from '../activity/activity-context'
import { chooseMotion, motionPreference } from '../client/preferences'
import { configureClientPlatform } from '../platform/runtime'
import { lobbyFor, useGalleryHost } from './ScoutingGallery'

declare global {
  interface Window {
    galleryLobbySnapshot?: LobbySnapshot
  }
}

/** Drive the real lobby and catalog routes without SDK sign-in or a session socket. */
export function ActivityGallery(props: ParentProps) {
  const navigate = useNavigate()
  const [search] = useSearchParams()
  const initialLobby = lobbyFor(search.roster === 'ffa' ? 'ffa' : 'squad', false)
  // The actual lobby route uses this key even when the roster changes.
  initialLobby.id = 'gallery-lobby'
  const [lobby, setLobby] = createSignal(initialLobby)
  const viewer =
    search.viewer === 'guest'
      ? { playerId: 'sc-guest', displayName: 'Guest' }
      : initialLobby.entries[search.viewer === 'member' ? 1 : 0]!
  useGalleryHost(viewer)

  const catalogPath = '/saved-games'
  const controller: ActivityControllerContextValue = {
    state: (): ActivityState => ({
      status: 'lobby-waiting',
      lobby: lobby(),
      joinPending: false,
      joinEligibility: { canJoin: true, blockedReason: null, pendingSlot: null },
    }),
    newFeaturesEnabled: () => search.features === 'on',
    playerId: () => viewer.playerId,
    canSwitchTargets: true,
    canResumeSelection: () => true,
    availableTargets: () => [],
    pickerBusy: () => false,
    pickerError: () => null,
    lastResolvedSelection: () => null,
    currentTargetKey: () => 'gallery-lobby',
    openOverview: () => navigate('/lobby-overview'),
    openPractice: () => {},
    openAutosaveUpload: () => {},
    openAutosaveFolderUpload: () => {},
    openAutosaveCatalog: () => navigate(catalogPath),
    canViewAutosaveCatalog: () => true,
    canExportPlayerData: () => false,
    exportPlayerData: async () => {},
    playerDataExportState: () => ({ status: 'idle' }),
    handleTargetSelection: async () => {},
    restoreLastSelection: async () => navigate('/activity-lobby/gallery-lobby'),
    transitionToDraft: () => {},
  }

  const previousMotion = motionPreference()
  if (search.motion === 'full' || search.motion === 'reduced') chooseMotion(search.motion)
  configureClientPlatform('discord-embedded', 'token')
  onSettled(() => {
    window.galleryLobbySnapshot = initialLobby
    let active = true
    const refresh = async () => {
      const response = await fetch('/api/lobby/gallery-lobby')
      if (active && response.ok) setLobby((await response.json()) as LobbySnapshot)
    }
    const refreshVisible = () => {
      if (!document.hidden) void refresh()
    }
    document.addEventListener('gallery:refresh-lobby', refreshVisible)
    document.addEventListener('visibilitychange', refreshVisible)
    return () => {
      active = false
      delete window.galleryLobbySnapshot
      document.removeEventListener('gallery:refresh-lobby', refreshVisible)
      document.removeEventListener('visibilitychange', refreshVisible)
      chooseMotion(previousMotion)
    }
  })

  return <ActivityControllerContext value={controller}>{props.children}</ActivityControllerContext>
}
