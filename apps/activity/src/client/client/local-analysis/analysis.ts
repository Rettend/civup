import type { LocalAnalysisFile } from './folder-zip'
import type { CivupCompactPostgameReport } from '@civup/analyzer/postgame'
import { analyzeLocalRecording } from '@civup/analyzer'
import { listAutosaveZipEntries } from '@civup/civ6-save-metadata'
import { zipFolderFiles } from './folder-zip'

export const LOCAL_ANALYSIS_MAX_BYTES = 512 * 1024 * 1024

export type LocalAnalysisFailure = 'unreadable' | 'no-saves' | 'too-large'

export type { LocalAnalysisFile } from './folder-zip'

export type LocalAnalysisRequest = { name: string; bytes: ArrayBuffer } | { files: LocalAnalysisFile[] }

export type LocalAnalysisResult =
  | { ok: true; report: CivupCompactPostgameReport }
  | { ok: false; code: LocalAnalysisFailure }

export function analyzeLocalRequest(request: LocalAnalysisRequest): LocalAnalysisResult {
  const size =
    'files' in request ? request.files.reduce((sum, file) => sum + file.bytes.byteLength, 0) : request.bytes.byteLength
  if (size > LOCAL_ANALYSIS_MAX_BYTES) return { ok: false, code: 'too-large' }
  if ('files' in request && request.files.length === 0) return { ok: false, code: 'no-saves' }

  try {
    const name = 'files' in request ? 'folder.zip' : request.name
    const bytes = 'files' in request ? zipFolderFiles(request.files) : new Uint8Array(request.bytes)
    if (!/\.(civ6save|json)$/i.test(name) && listAutosaveZipEntries(bytes).length === 0)
      return { ok: false, code: 'no-saves' }
    // The analyzer reads LOCALAPPDATA to look for Civ's own databases, which a browser never has.
    const scope = globalThis as { process?: unknown }
    scope.process ??= { env: {} }
    return { ok: true, ...analyzeLocalRecording(name, bytes) }
  } catch (error) {
    console.error('Local game analysis failed', error)
    return { ok: false, code: isSizeError(error) ? 'too-large' : 'unreadable' }
  }
}

function isSizeError(error: unknown): boolean {
  if (error instanceof RangeError) return true
  return error instanceof Error && /size limit/i.test(error.message)
}
