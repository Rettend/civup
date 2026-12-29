import { resolve } from 'node:path'
import process from 'node:process'
import solid from '@solidjs/vite-plugin'
import UnoCSS from 'unocss/vite'
import { defineConfig } from 'vite-plus'
import { desktopFrontendServiceOrigin } from '../desktop/scripts/service-config'
import unoConfig from './uno.config'
import { localAnalysisShimPlugin } from './vite.local-analysis'
import { paceDataPlugin } from './vite.pace-data'

// The packaged app uses the same client and assets without a Worker. Connected
// builds use the selected public target. No remote page receives native capabilities.
export default defineConfig({
  root: import.meta.dirname,
  // History-route reloads must load assets from the Tauri origin, not the current route.
  base: '/',
  publicDir: 'public',
  envDir: false,
  resolve: {
    alias: [{ find: '~', replacement: resolve(import.meta.dirname, 'src') }],
    dedupe: ['solid-js', '@solidjs/web'],
  },
  define: {
    '__ASSET_REVISION_MAP__': '{}',
    'import.meta.env.VITE_CLIENT_SURFACE': JSON.stringify('desktop'),
    'import.meta.env.VITE_DISCORD_CLIENT_ID': JSON.stringify(''),
    'import.meta.env.VITE_CLIENT_SERVICE_ORIGIN': JSON.stringify(desktopFrontendServiceOrigin(process.env)),
  },
  plugins: [
    UnoCSS({ ...unoConfig, content: { filesystem: [resolve(import.meta.dirname, 'src/**/*.{ts,tsx}')] } }),
    solid(),
    localAnalysisShimPlugin(),
    paceDataPlugin(),
  ],
  worker: { format: 'es', plugins: () => [localAnalysisShimPlugin()] },
  server: {
    port: 1420,
    strictPort: true,
    forwardConsole: { unhandledErrors: true, logLevels: ['error', 'warn', 'info', 'log', 'debug'] },
  },
  build: {
    outDir: '../desktop/dist',
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, 'index.html'),
        overlay: resolve(import.meta.dirname, 'pace-overlay.html'),
      },
    },
  },
})
