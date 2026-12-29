import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from 'vitest'

// Vitest runs from apps/activity.
const css = readFileSync(resolve('src/client/client/client.css'), 'utf8')

test('turning animations off finishes them instead of removing them', () => {
  // Removing an animation and adding it back restarts it. If the Animations Off rule removed animations, switching
  // them on again would replay every fade, flash and glow already on screen, including on inactive draft slots.
  const rule = css.match(/:root\[data-motion='reduced'\] \*::after\s*\{([^}]*)\}/)?.[1] ?? ''
  expect(rule).toContain('animation-duration: 0s !important')
  expect(rule).toContain('animation-iteration-count: 1 !important')
  expect(rule).not.toMatch(/animation:\s*none/)
})
