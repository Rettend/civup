export type FloatingSide = 'top' | 'right' | 'bottom' | 'left'

interface Rect {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

export function floatingPosition(
  anchor: Rect,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  preferred: FloatingSide,
  scale = 1,
  /** `start` lines the surface up with the trigger's edge. `keepClear` shortens it rather than cover the trigger. */
  options: { align?: 'center' | 'start'; keepClear?: boolean } = {},
) {
  const gap = 8 * scale
  const edge = 8 * scale
  const space = {
    top: anchor.top - edge,
    right: viewport.width - anchor.right - edge,
    bottom: viewport.height - anchor.bottom - edge,
    left: anchor.left - edge,
  }
  const opposite: Record<FloatingSide, FloatingSide> = { top: 'bottom', right: 'left', bottom: 'top', left: 'right' }
  const sides: FloatingSide[] = [preferred, opposite[preferred], 'top', 'bottom', 'right', 'left']
  const fits = (side: FloatingSide) =>
    space[side] >= (side === 'left' || side === 'right' ? size.width : size.height) + gap
  const fitting = sides.find(fits)
  const fallback: FloatingSide[] = options.keepClear ? ['bottom', 'top'] : sides
  const side = fitting ?? fallback.reduce((best, next) => (space[next] > space[best] ? next : best))
  const maxHeight = !fitting && options.keepClear ? Math.max(0, space[side] - gap) : undefined
  const height = maxHeight ?? size.height
  const start = options.align === 'start'
  const x =
    side === 'left'
      ? anchor.left - size.width - gap
      : side === 'right'
        ? anchor.right + gap
        : anchor.left + (start ? 0 : (anchor.width - size.width) / 2)
  const y =
    side === 'top'
      ? anchor.top - height - gap
      : side === 'bottom'
        ? anchor.bottom + gap
        : anchor.top + (start ? 0 : (anchor.height - height) / 2)
  return {
    side,
    left: Math.max(edge, Math.min(x, viewport.width - size.width - edge)) / scale,
    top: Math.max(edge, Math.min(y, viewport.height - height - edge)) / scale,
    maxHeight: maxHeight === undefined ? undefined : maxHeight / scale,
  }
}

export function bodyZoom() {
  const zoom = Number.parseFloat(getComputedStyle(document.body).zoom)
  return Number.isFinite(zoom) && zoom > 0 ? zoom : 1
}
