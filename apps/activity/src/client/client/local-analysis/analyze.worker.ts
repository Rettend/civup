import type { LocalAnalysisRequest } from './analysis'
import { analyzeLocalRequest } from './analysis'

self.addEventListener('message', (event: MessageEvent<LocalAnalysisRequest>) => {
  self.postMessage(analyzeLocalRequest(event.data), { transfer: [] })
})
