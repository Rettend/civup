import type { LobbyModeValue } from './helpers'
import type { Accessor } from 'solid-js'
import type { LobbySnapshot } from '~/client/stores'
import { action, createOptimistic, onSettled } from 'solid-js'
import { createDefaultGameSettingsAgreement } from '@civup/game'
import { t } from '~/client/client/i18n'
import { updateLobbyConfig, updateLobbyMode, userId } from '~/client/stores'

type LobbyConfigRequest = Parameters<typeof updateLobbyConfig>[3]
/** `ranked` is sent as the lobby's game settings, built from the newest lobby when the request leaves. */
export type LobbyConfigPatch = Omit<LobbyConfigRequest, 'gameSettings'> & { ranked?: boolean }

export function toLobbyConfigRequest(patch: LobbyConfigPatch, lobby: LobbySnapshot): LobbyConfigRequest {
  if (!Object.hasOwn(patch, 'ranked')) return patch
  const { ranked, ...request } = patch
  const saved = lobby.draftConfig.gameSettings
  const playType = ranked === false ? 'normal' : 'ranked'
  if ((saved?.playType ?? 'ranked') === playType) return request
  const base = saved ?? createDefaultGameSettingsAgreement({ redDeath: lobby.draftConfig.redDeath })
  return { ...request, gameSettings: { ...base, playType, revision: (saved?.revision ?? 0) + 1 } }
}

interface LobbyConfigEdit {
  id: string
  patch: LobbyConfigPatch
  mode?: LobbyModeValue
}

class LobbyConfigSaveError extends Error {}

function mergeEdits(previous: LobbyConfigEdit | null, edit: LobbyConfigEdit): LobbyConfigEdit {
  if (previous?.id !== edit.id) return edit
  const patch = { ...previous.patch, ...edit.patch }
  // A seat count chosen for the previous game mode does not apply to the new one.
  if (edit.mode && edit.mode !== previous.mode && !Object.hasOwn(edit.patch, 'targetSize')) delete patch.targetSize
  return { id: edit.id, patch, mode: edit.mode ?? previous.mode }
}

export function createLobbyConfigSave(
  lobby: Accessor<LobbySnapshot | null>,
  acceptSnapshot: (snapshot: LobbySnapshot) => void,
  showError: (message: string) => void,
  /** Sends each request; the draft setup page passes its lobby request lane so settings and seat moves take turns. */
  send: <T>(request: () => Promise<T>) => Promise<T> = request => request(),
) {
  const [optimistic, setOptimistic] = createOptimistic((): LobbyConfigEdit | null => null)
  let latestEdit: LobbyConfigEdit | null = null
  let queued: LobbyConfigEdit | null = null
  let saving: Promise<boolean> | null = null
  let disposed = false
  onSettled(() => () => {
    disposed = true
  })

  const isSuperseded = (edit: LobbyConfigEdit) =>
    queued?.id === edit.id &&
    (!edit.mode || queued.mode != null) &&
    Object.keys(edit.patch).every(key => queued && Object.hasOwn(queued.patch, key))

  async function saveQueuedEdits() {
    let succeeded = true
    let confirmed: LobbySnapshot | null = null
    try {
      while (queued) {
        const edit = queued
        queued = null
        let current = lobby()
        const actor = userId()
        if (disposed || current?.id !== edit.id || current.status !== 'open' || !actor || current.hostId !== actor)
          continue
        // The next request can start before Solid publishes the accepted response.
        if (confirmed?.id === current.id && confirmed.revision >= current.revision) current = confirmed
        try {
          if (edit.mode && edit.mode !== current.mode) {
            const [mode, nextMode]: [LobbySnapshot['mode'], LobbyModeValue] = [current.mode, edit.mode]
            const result: Awaited<ReturnType<typeof updateLobbyMode>> = await send(() =>
              updateLobbyMode(mode, edit.id, actor, nextMode),
            )
            if (!result.ok) throw new LobbyConfigSaveError(result.error)
            if (disposed || lobby()?.id !== edit.id) continue
            current = confirmed = result.lobby
            acceptSnapshot(confirmed)
          }
          const request = toLobbyConfigRequest(edit.patch, current)
          if (Object.keys(request).length > 0) {
            const mode: LobbySnapshot['mode'] = current.mode
            const result: Awaited<ReturnType<typeof updateLobbyConfig>> = await send(() =>
              updateLobbyConfig(mode, edit.id, actor, request),
            )
            if (!result.ok) throw new LobbyConfigSaveError(result.error)
            if (!disposed && lobby()?.id === edit.id) {
              confirmed = result.lobby
              acceptSnapshot(confirmed)
            }
          }
        } catch (error) {
          if (disposed || lobby()?.id !== edit.id) continue
          // A failure only becomes irrelevant when newer edits replace all its values.
          if (!isSuperseded(edit)) {
            succeeded = false
            if (!(error instanceof LobbyConfigSaveError)) console.error('Failed to save lobby settings', error)
            showError(error instanceof LobbyConfigSaveError ? error.message : t('draft_setup_failed_to_save'))
          }
        }
      }
      return succeeded
    } finally {
      latestEdit = null
      saving = null
    }
  }

  const save = action(function* (
    id: string,
    patch: LobbyConfigPatch,
    mode?: LobbyModeValue,
  ): Generator<Promise<boolean>, boolean, boolean> {
    const edit = { id, patch, mode }
    const merged = mergeEdits(latestEdit, edit)
    latestEdit = merged
    setOptimistic(merged)
    queued = mergeEdits(queued, edit)
    // The config route reads, validates and writes the session in multiple steps.
    // Wait for that entire request before sending the latest queued settings.
    return yield (saving ??= Promise.resolve().then(saveQueuedEdits))
  })

  return {
    optimistic: () => {
      const edit = optimistic()
      return edit?.id === lobby()?.id ? edit : null
    },
    save,
    wait: () => saving,
  }
}
