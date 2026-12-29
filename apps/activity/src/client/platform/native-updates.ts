import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'current'
  | 'downloading'
  | 'ready'
  | 'preparing'
  | 'installing'
  | 'complete'
  | 'failed'
  | 'installFailed'
  | 'cancelled'
export interface UpdateStatus {
  revision: number
  operationId: string | null
  selectionId: string | null
  payloadId: string | null
  configured: boolean
  installEnabled: boolean
  currentVersion: string
  version: string | null
  phase: UpdatePhase
  downloaded: number
  total: number | null
}
export const nativeUpdates = {
  status: () => invoke<UpdateStatus>('update_status'),
  check: () => invoke<UpdateStatus>('update_check'),
  download: (selectionId: string) => invoke<UpdateStatus>('update_download', { selectionId }),
  install: (selectionId: string, payloadId: string) =>
    invoke<UpdateStatus>('update_install', { selectionId, payloadId }),
  cancel: (operationId: string) => invoke<UpdateStatus>('update_cancel', { operationId }),
  subscribe: (receive: (status: UpdateStatus) => void) =>
    listen<UpdateStatus>('desktop-update', event => receive(event.payload)),
}
