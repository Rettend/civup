import type { DeliveryAdapter, LocalAlert } from '../client/notification-dispatcher'
import { invoke } from '@tauri-apps/api/core'
import { createSignal } from 'solid-js'
import brand from '../../../../../config/brand.json'
import { isDesktop, isEmbedded } from './desktop-platform'

export type SystemPermission = 'unavailable' | 'default' | 'denied' | 'granted' | 'failed'
export type SoundPermission = 'unavailable' | 'locked' | 'ready' | 'failed'
export function createLocalDelivery(label: (alert: LocalAlert) => string) {
  const [system, setSystem] = createSignal<SystemPermission>('unavailable')
  const [sound, setSound] = createSignal<SoundPermission>('unavailable')
  const [requesting, setRequesting] = createSignal(false)
  let epoch = 0
  let audio: AudioContext | null = null
  let active: Notification | null = null
  let systemInFlight = false
  let requestInFlight = false
  let lastSound = -Infinity
  const browserAvailable = () =>
    !isEmbedded() && typeof Notification !== 'undefined' && globalThis.isSecureContext === true
  const soundAvailable = () => typeof AudioContext !== 'undefined'
  function reset() {
    epoch++
    active?.close()
    active = null
    if (audio) void audio.close().catch(() => {})
    audio = null
    setSound(soundAvailable() ? 'locked' : 'unavailable')
    setRequesting(false)
    requestInFlight = false
    lastSound = -Infinity
  }
  /** Reads only. Never asks for consent during mount, focus, or event handling. */
  async function inspect() {
    const version = epoch
    setSound(audio?.state === 'running' ? 'ready' : soundAvailable() ? 'locked' : 'unavailable')
    if (isDesktop()) {
      try {
        const permission = await invoke<SystemPermission>('notification_permission')
        if (version === epoch) setSystem(permission)
      } catch {
        if (version === epoch) setSystem('failed')
      }
    } else {
      setSystem(browserAvailable() ? Notification.permission : 'unavailable')
    }
  }
  /** Call directly from a button click, not an effect or asynchronous event callback. */
  async function requestSystem() {
    if (requestInFlight) return
    requestInFlight = true
    const version = epoch
    setRequesting(true)
    try {
      const permission = isDesktop()
        ? await invoke<SystemPermission>('notification_request_permission')
        : browserAvailable()
          ? await Notification.requestPermission()
          : 'unavailable'
      if (version === epoch) setSystem(permission)
    } catch {
      if (version === epoch) setSystem('failed')
    } finally {
      if (version === epoch) {
        requestInFlight = false
        setRequesting(false)
      }
    }
  }
  /** Unlocks audio without a test beep. Suspended audio is never resumed by a received alert. */
  async function enableSound() {
    if (!soundAvailable()) return
    const version = epoch
    try {
      audio ??= new AudioContext()
      const context = audio
      await context.resume()
      if (version === epoch && context === audio) setSound(context.state === 'running' ? 'ready' : 'locked')
    } catch {
      if (version === epoch) setSound('failed')
    }
  }
  const adapter: DeliveryAdapter = {
    reset,
    async deliver(channel, alert, current) {
      if (!current()) return
      const version = epoch
      if (channel === 'sound') {
        if (!audio || audio.state !== 'running') {
          setSound(soundAvailable() ? 'locked' : 'unavailable')
          return
        }
        if (Date.now() - lastSound < 2000) return
        lastSound = Date.now()
        const oscillator = audio.createOscillator()
        const gain = audio.createGain()
        oscillator.frequency.value = 660
        gain.gain.setValueAtTime(0.07, audio.currentTime)
        gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + 0.16)
        oscillator.connect(gain)
        gain.connect(audio.destination)
        oscillator.start()
        oscillator.stop(audio.currentTime + 0.18)
        oscillator.addEventListener(
          'ended',
          () => {
            oscillator.disconnect()
            gain.disconnect()
          },
          { once: true },
        )
        return
      }
      if (system() !== 'granted' || systemInFlight) return
      systemInFlight = true
      try {
        if (isDesktop()) {
          // No JS notification SDK, scheduling, or extra permission surface.
          const permission = await invoke<SystemPermission>('notification_permission')
          if (version !== epoch || !current()) return
          setSystem(permission)
          if (permission === 'granted') await invoke('notification_show', { body: label(alert) })
        } else {
          if (!browserAvailable()) {
            setSystem('unavailable')
            return
          }
          setSystem(Notification.permission)
          if (Notification.permission !== 'granted' || !current()) return
          active?.close()
          active = new Notification(brand.name, { body: label(alert), tag: 'civup-local', silent: true })
        }
      } catch {
        if (version === epoch) setSystem('failed')
      } finally {
        systemInFlight = false
      }
    },
  }
  return { system, sound, requesting, inspect, requestSystem, enableSound, adapter }
}
