import { resolve } from 'node:path'
import { defineConfig } from '@playwright/test'

const activityProjects = [
  { width: 1536, height: 816, features: 'off' },
  { width: 1360, height: 874, features: 'on' },
].map(({ width, height, features }) => ({
  name: `${width}x${height}-features-${features}`,
  testMatch: ['activity.spec.ts', 'live-activity.spec.ts', 'live-reconnect.spec.ts'],
  use: { viewport: { width, height } },
}))

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  outputDir: resolve(import.meta.dirname, '../../.local/ui-test-results'),
  timeout: 30_000,
  expect: { timeout: 2_500 },
  workers: 2,
  reporter: 'list',
  use: {
    actionTimeout: 5_000,
    deviceScaleFactor: 1,
    locale: 'en-US',
    timezoneId: 'UTC',
    serviceWorkers: 'block',
  },
  projects: [
    ...activityProjects,
    { name: 'baselines', testMatch: 'visual.spec.ts', use: { viewport: { width: 1536, height: 816 } } },
  ],
})
