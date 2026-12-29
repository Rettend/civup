import { createSignal, onSettled } from 'solid-js'
import { A } from './Link'
import { chooseMotion, motionPreference, readPreference, writePreference } from './preferences'

export function clampPosition(x: number, y: number, width: number, height: number) {
  return {
    x: Math.max(8, Math.min(x, Math.max(8, width - 208))),
    y: Math.max(44, Math.min(y, Math.max(44, height - 120))),
  }
}

export default function DevelopmentWidget() {
  let initial = { x: 180, y: 60 }
  try {
    const saved = JSON.parse(readPreference('dev-position') ?? 'null')
    if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) initial = saved
  } catch {
    /* Ignore older preferences. */
  }
  const [position, setPosition] = createSignal(initial)
  let drag: { x: number; y: number; left: number; top: number } | null = null
  const move = (x: number, y: number) => {
    const next = clampPosition(x, y, window.innerWidth, window.innerHeight)
    setPosition(next)
    writePreference('dev-position', JSON.stringify(next))
  }
  onSettled(() => {
    const resize = () => {
      const p = position()
      move(p.x, p.y)
    }
    resize()
    window.addEventListener('resize', resize)
    return () => window.removeEventListener('resize', resize)
  })
  return (
    <aside
      class="client-dev"
      style={{ left: `${position().x}px`, top: `${position().y}px` }}
      aria-label="Development controls"
    >
      <button
        class="client-dev-handle"
        aria-label="Move development controls with arrow keys"
        onKeyDown={event => {
          const step = event.shiftKey ? 30 : 10
          const p = position()
          if (event.key.startsWith('Arrow')) {
            event.preventDefault()
            move(
              p.x + (event.key === 'ArrowRight' ? step : event.key === 'ArrowLeft' ? -step : 0),
              p.y + (event.key === 'ArrowDown' ? step : event.key === 'ArrowUp' ? -step : 0),
            )
          }
        }}
        onPointerDown={event => {
          drag = { x: event.clientX, y: event.clientY, left: position().x, top: position().y }
          event.currentTarget.setPointerCapture(event.pointerId)
        }}
        onPointerMove={event => {
          if (drag) move(drag.left + event.clientX - drag.x, drag.top + event.clientY - drag.y)
        }}
        onPointerUp={() => {
          drag = null
        }}
        onPointerCancel={() => {
          drag = null
        }}
      >
        Drag to move development tools
      </button>
      <div class="client-dev-actions">
        <A href="/overview">Overview</A>
        <A href="/leaders">Leaders</A>
        <A href="/settings">Settings</A>
        <button onClick={() => chooseMotion(motionPreference() === 'reduced' ? 'full' : 'reduced')}>
          Toggle motion
        </button>
        <button onClick={() => move(180, 60)}>Reset position</button>
      </div>
    </aside>
  )
}
