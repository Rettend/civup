import { expect, test } from 'bun:test'
import {
  assertNativeDesktopConfig,
  desktopServiceCsp,
  desktopServiceConfig,
  desktopFrontendServiceOrigin,
} from '../apps/desktop/scripts/service-config'
import { fixtureTargetOptions, fixtureAlternateTarget } from './cloudflare-fixtures'

test('desktop defaults to standard and requires explicit offline selection', () => {
  expect(desktopServiceConfig(undefined, false, fixtureTargetOptions).target).toBe('standard')
  expect(desktopServiceConfig(undefined, true)).toEqual({ target: null, serviceOrigin: '' })
  expect(desktopServiceConfig('alternate', false, fixtureTargetOptions).serviceOrigin).toBe(
    fixtureAlternateTarget.activityOrigin,
  )
  for (const target of ['', 'missing', '../outside'])
    expect(() => desktopServiceConfig(target, false, fixtureTargetOptions)).toThrow()
  expect(() => desktopServiceConfig('alternate', true, fixtureTargetOptions)).toThrow('Remove CIVUP_TARGET')
})

test('frontend rejects raw Tauri builds without prepared configuration', () => {
  for (const env of [
    {},
    { CIVUP_TARGET: 'standard' },
    { CIVUP_TARGET: 'standard', CIVUP_CLIENT_SERVICE_ORIGIN: 'https://example.invalid' },
    { TAURI_CONFIG: 'null' },
    { TAURI_CONFIG: '{' },
    { TAURI_CONFIG: JSON.stringify({ plugins: { civup: { target: 'standard' } } }) },
  ])
    expect(() => desktopFrontendServiceOrigin(env)).toThrow('bun run desktop:build')
})

test('native configuration cannot retain a second service origin', () => {
  expect(() => assertNativeDesktopConfig({})).not.toThrow()
  expect(() => assertNativeDesktopConfig({ serviceOrigin: 'https://example.invalid' })).toThrow('Set CIVUP_TARGET')
  expect(() => assertNativeDesktopConfig({ serviceOrigin: null })).toThrow('Remove serviceOrigin')
})

test('CSP uses the same target for HTTPS and WebSocket connections', () => {
  const base = "default-src 'self'; connect-src 'self' ipc: http://ipc.localhost"
  expect(desktopServiceCsp(base, '')).toBe(base)
  expect(desktopServiceCsp(base, fixtureAlternateTarget.activityOrigin)).toBe(
    `${base} ${fixtureAlternateTarget.activityOrigin} ${fixtureAlternateTarget.activityOrigin.replace('https:', 'wss:')}`,
  )
})
