import type { LocalAnalysisFile, LocalAnalysisRequest, LocalAnalysisResult } from './analysis'

export type { LocalAnalysisFailure, LocalAnalysisResult } from './analysis'

const MAX_BYTES = 512 * 1024 * 1024

/** Analyses a recording ZIP, a single save, or the files of a picked folder in a Web Worker. */
export async function analyzeLocalGame(input: File | File[]): Promise<LocalAnalysisResult> {
  const files = Array.isArray(input) ? input : [input]
  if (files.reduce((sum, file) => sum + file.size, 0) > MAX_BYTES) return { ok: false, code: 'too-large' }
  if (files.length === 0) return { ok: false, code: 'no-saves' }

  let request: LocalAnalysisRequest
  let transfer: ArrayBuffer[]
  try {
    if (Array.isArray(input)) {
      const entries: LocalAnalysisFile[] = await Promise.all(
        input.map(async file => ({ path: file.webkitRelativePath || file.name, bytes: await file.arrayBuffer() })),
      )
      request = { files: entries }
      transfer = entries.map(entry => entry.bytes)
    } else {
      const bytes = await input.arrayBuffer()
      request = { name: input.name, bytes }
      transfer = [bytes]
    }
  } catch (error) {
    console.error('Could not read the chosen game files', error)
    return { ok: false, code: 'unreadable' }
  }

  const worker = new Worker(new URL('./analyze.worker.ts', import.meta.url), { type: 'module' })
  try {
    return await new Promise<LocalAnalysisResult>(resolve => {
      worker.addEventListener('message', (event: MessageEvent<LocalAnalysisResult>) => resolve(event.data))
      worker.addEventListener('error', event => {
        console.error('Local game analysis stopped', event.message || event)
        resolve({ ok: false, code: 'unreadable' })
      })
      worker.addEventListener('messageerror', () => resolve({ ok: false, code: 'unreadable' }))
      worker.postMessage(request, transfer)
    })
  } finally {
    worker.terminate()
  }
}
