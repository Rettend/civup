import type { Plugin } from 'vite'
import { resolve } from 'node:path'
import solid from '@solidjs/vite-plugin'
import UnoCSS from 'unocss/vite'
import { defineConfig } from 'vite-plus'
import { benchmarkFixture } from '../../packages/civup-analyzer/src/benchmark.fixture'
import unoConfig from './uno.config'
import { paceDataPlugin } from './vite.pace-data'

const account = resolve(import.meta.dirname, 'src/client/client/account.ts')
const accountStub = resolve(import.meta.dirname, 'src/client/gallery/account-stub.ts')
const discord = resolve(import.meta.dirname, 'src/client/discord.ts')
const discordStub = resolve(import.meta.dirname, 'src/client/gallery/discord-stub.ts')

/** Every import of the account module gets the synthetic signed-in player. */
function galleryAccount(): Plugin {
  return {
    name: 'civup-gallery-account',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || importer === accountStub || !/(^|\/)account(\.ts)?$/.test(source)) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      return resolved && resolve(resolved.id) === account ? accountStub : null
    },
  }
}

/** The real Activity entry signs in as a synthetic Discord user instead of loading the Discord SDK. */
function galleryDiscord(): Plugin {
  return {
    name: 'civup-gallery-discord',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!importer || importer === discordStub || !/(^|\/)discord(\.ts)?$/.test(source)) return null
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true })
      return resolved && resolve(resolved.id) === discord ? discordStub : null
    },
  }
}

/** Typical timings of one leader for team games and of every leader for duels, and ranges wide enough to see. */
function galleryPaceData() {
  const data = benchmarkFixture()
  const cohort = {
    ...data.references[0]!.cohort,
    leader: 'LEADER_GITARJA',
    mode: 'team' as const,
    source: 'civgg' as const,
  }
  const typical = { firstSettler: 8, secondCity: 14, firstBuilder: 11, firstDistrict: 23, campus: 28 }
  const own = Object.entries(typical).map(([metric, p50]) => ({
    ...data.references[0]!,
    cohort,
    metric,
    turn: null,
    n: 48,
    p25: p50 - 2,
    p50,
    p75: p50 + 3,
  }))
  const duel = own.map(row => ({
    ...row,
    cohort: { ...cohort, leader: '*', mode: 'duel' as const },
    p50: row.p50 + 1,
  }))
  const wide = data.series.map(
    ([series, metric, points]) =>
      [
        series,
        metric,
        points.map(([turn, n, , p50]) => [turn, n, p50 * 0.8, p50, p50 * 1.2]),
      ] as (typeof data.series)[number],
  )
  const series = wide
    .filter(([series]) => series.leader === 'LEADER_TRAJAN')
    .map(([series, ...rest]) => [{ ...series, leader: cohort.leader }, ...rest] as (typeof data.series)[number])
  return { series: [...wide, ...series], references: [...data.references, ...own, ...duel] as typeof data.references }
}

// Gallery-only build of synthetic fixtures. It never ships: the client and Worker builds use their own entries.
// No service origin is set, so public reads stay unconfigured and make no network calls.
export default defineConfig({
  root: import.meta.dirname,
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
    'import.meta.env.VITE_CLIENT_SERVICE_ORIGIN': JSON.stringify(''),
  },
  plugins: [
    galleryAccount(),
    galleryDiscord(),
    UnoCSS({ ...unoConfig, content: { filesystem: [resolve(import.meta.dirname, 'src/**/*.{ts,tsx}')] } }),
    solid(),
    paceDataPlugin(galleryPaceData()),
  ],
  build: {
    outDir: resolve(import.meta.dirname, '../../.local/ui-gallery'),
    emptyOutDir: true,
    target: 'es2022',
    rollupOptions: {
      input: {
        gallery: resolve(import.meta.dirname, 'gallery.html'),
        // The real Activity entry, opened by browser tests with a Discord launch query.
        activity: resolve(import.meta.dirname, 'activity-gallery.html'),
      },
    },
  },
})
