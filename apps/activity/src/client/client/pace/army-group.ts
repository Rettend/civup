import type { BenchmarkMode, LivePace } from './types'
import type { ArmyGroup } from '@civup/analyzer/pace/benchmarks'
import { createMemo, createSignal, onSettled } from 'solid-js'
import thresholds from 'virtual:civup/army-thresholds'
import { automaticArmyGroup } from '@civup/analyzer/pace/benchmarks'

const key = 'civup:pace-army'
interface Pin {
  id: string
  group: ArmyGroup
}

function readPin(): Pin | null {
  try {
    const pin = JSON.parse(localStorage.getItem(key) ?? 'null') as Pin | null
    return pin && ['all', 'war', 'freesim'].includes(pin.group) ? pin : null
  } catch {
    return null
  }
}

export function useArmyGroup(pace: () => LivePace | null, mode: () => BenchmarkMode | null) {
  const [pin, setPin] = createSignal(readPin())
  const id = () => pace()?.gameId ?? pace()?.sessionId
  const locked = () => (id() && pin()?.id === id() ? pin()?.group : undefined)
  onSettled(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) setPin(readPin())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  })
  const value = createMemo(() => {
    const current = pace()
    const format = mode()
    if (!format || !current) return 'all'
    return (
      locked() ??
      automaticArmyGroup(format, current.rows, current.speed === 'GAMESPEED_ONLINE' ? thresholds[format] : [])
    )
  })
  function choose(group: ArmyGroup) {
    const game = id()
    if (!game) return
    const next = locked() === group ? null : { id: game, group }
    setPin(next)
    try {
      if (next) localStorage.setItem(key, JSON.stringify(next))
      else localStorage.removeItem(key)
    } catch (error) {
      console.error('Could not save pace choice', error)
    }
  }
  return { value, locked, choose }
}
