import type { Plugin } from 'vite'
import { resolve } from 'node:path'

const shimDirectory = resolve(import.meta.dirname, 'src/client/client/local-analysis/shims')

export const localAnalysisShims: Record<string, string> = {
  'node:zlib': resolve(shimDirectory, 'zlib.ts'),
  'node:crypto': resolve(shimDirectory, 'crypto.ts'),
  'node:fs': resolve(shimDirectory, 'fs.ts'),
  'node:path': resolve(shimDirectory, 'path.ts'),
  'bun:sqlite': resolve(shimDirectory, 'sqlite.ts'),
}

/** Swaps the analyzer's Node and Bun imports for browser versions, only for imports from the analyzer. */
export function localAnalysisShimPlugin(): Plugin {
  return {
    name: 'civup-local-analysis-shims',
    enforce: 'pre',
    applyToEnvironment: environment => environment.config.consumer === 'client',
    resolveId(source, importer) {
      const shim = localAnalysisShims[source]
      if (!shim || !importer || !/[\\/]packages[\\/]civup-analyzer[\\/]/.test(importer)) return null
      return shim
    },
  }
}
