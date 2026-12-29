import { invoke } from '@tauri-apps/api/core'
import { createSignal } from 'solid-js'
import { parseCiv6SaveMetadata } from '@civup/civ6-save-metadata'

/** The match whose saves could not be matched to its players, so the host has to do it. */
const [unmatchedRecording, setUnmatchedRecording] = createSignal<string | null>(null)
export { unmatchedRecording }
const REFUSALS = 2

interface SaveCandidate {
  sha256: string
  sessionId: string
  sessionVersion: number
  accountId: string
  header: string
}

type AutoRecordingResponse = SaveCandidate | { linked: true; unmatched?: string } | null

function slotMetadata(header: string) {
  try {
    const bytes = Uint8Array.from(atob(header), c => c.charCodeAt(0))
    const { players } = parseCiv6SaveMetadata(bytes)
    if (players.length < 2 || players.length > 12 || players.some(player => !player.leader)) return null
    return players.map(({ slot, leader }) => ({ slot, leader }))
  } catch {
    return null
  }
}

/** Runs with the desktop shell, including when a match page isn't open. */
export function startAutomaticRecording(accountId: () => string | null, refresh: () => void) {
  const excluded = new Map<string, number>()
  let refused = { session: '', count: 0 }
  const linked = (unmatched: string | null = null) => {
    refused = { session: '', count: 0 }
    setUnmatchedRecording(unmatched)
    refresh()
  }
  let owner: string | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  async function check() {
    const current = accountId()
    if (!current) return
    if (current !== owner) {
      owner = current
      excluded.clear()
      refused = { session: '', count: 0 }
      setUnmatchedRecording(null)
    }
    const now = Date.now()
    for (const [hash, expiresAt] of excluded) if (expiresAt <= now) excluded.delete(hash)
    const result = await invoke<AutoRecordingResponse>('companion_auto_recording', { excluded: [...excluded.keys()] })
    if (!result || stopped || accountId() !== current) return
    if ('linked' in result) {
      linked(result.unmatched)
      return
    }
    if (result.accountId !== current) return
    const { header, ...candidate } = result
    const slots = slotMetadata(header)
    if (slots) {
      const confirmed = await invoke<AutoRecordingResponse>('companion_auto_recording', {
        excluded: [],
        observation: { ...candidate, slots },
      })
      if (confirmed && 'linked' in confirmed && !stopped && accountId() === current) {
        linked()
        return
      }
    }
    excluded.set(candidate.sha256, now + 5 * 60_000)
    refused = { session: candidate.sessionId, count: refused.session === candidate.sessionId ? refused.count + 1 : 1 }
    if (refused.count >= REFUSALS) setUnmatchedRecording(candidate.sessionId)
    if (excluded.size > 64) excluded.delete(excluded.keys().next().value!)
  }
  const poll = () => {
    void check()
      .catch(error => console.error('Automatic recording failed', error))
      .finally(() => {
        if (!stopped) timer = setTimeout(poll, 15_000)
      })
  }
  // Give the account and recording settings their normal startup load.
  timer = setTimeout(poll, 1000)
  return () => {
    stopped = true
    clearTimeout(timer)
  }
}
