import { zipSync } from 'fflate'

export interface LocalAnalysisFile {
  path: string
  bytes: ArrayBuffer
}

/** Stores a picked folder uncompressed, keeping each file's relative path. */
export function zipFolderFiles(files: readonly LocalAnalysisFile[]): Uint8Array {
  const entries: Record<string, [Uint8Array, { level: 0 }]> = {}
  for (const file of files) {
    const path = file.path.replace(/\\/g, '/').replace(/^\/+/, '')
    if (path) entries[path] = [new Uint8Array(file.bytes), { level: 0 }]
  }
  return zipSync(entries)
}
