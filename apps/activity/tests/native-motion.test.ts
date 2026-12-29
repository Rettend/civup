import { flush } from 'solid-js'
import { expect, test, vi } from 'vite-plus/test'
import { animateWithMotion, chooseMotion } from '../src/client/client/preferences'
test('Reduced gates later animation creation; Full overrides the system preference', () => {
  const animate = vi.fn(() => ({}) as Animation)
  const element = document.createElement('div')
  element.animate = animate
  vi.stubGlobal('matchMedia', () => ({ matches: true }))
  chooseMotion('reduced')
  flush()
  expect(animateWithMotion(element, [], { duration: 100 })).toBeNull()
  expect(animateWithMotion(element, [], { duration: 100 })).toBeNull()
  chooseMotion('system')
  flush()
  expect(animateWithMotion(element, [], { duration: 100 })).toBeNull()
  chooseMotion('full')
  flush()
  expect(animateWithMotion(element, [], { duration: 100 })).not.toBeNull()
  expect(animate).toHaveBeenCalledOnce()
  chooseMotion('system')
  flush()
})
