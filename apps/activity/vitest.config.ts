import { fileURLToPath } from 'node:url'
import solid from '@solidjs/vite-plugin'
import { defineConfig } from 'vite-plus'
import { benchmarkFixture } from '../../packages/civup-analyzer/src/benchmark.fixture'
import { paceDataPlugin } from './vite.pace-data'

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  envDir: false,
  plugins: [solid(), paceDataPlugin(benchmarkFixture())],
  resolve: {
    alias: {
      '~': fileURLToPath(new URL('./src', import.meta.url)),
      'virtual:uno.css': fileURLToPath(new URL('./tests/empty.css', import.meta.url)),
    },
    dedupe: ['solid-js', '@solidjs/web'],
  },
  test: {
    include: ['tests/**/*.test.{ts,tsx}'],
    environment: './tests/activity-dom-environment.ts',
    environmentOptions: { happyDOM: { url: 'http://localhost/' } },
    setupFiles: ['./tests/setup-dom.ts'],
    isolate: true,
    restoreMocks: true,
    unstubGlobals: true,
    coverage: {
      provider: 'v8',
      reporter: ['text', 'lcov'],
      reportsDirectory: '../../coverage/activity',
      include: ['src/**/*.{ts,tsx}'],
      exclude: ['src/**/*.d.ts'],
    },
  },
})
