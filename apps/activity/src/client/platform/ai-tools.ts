import { invoke } from '@tauri-apps/api/core'

export interface AiToolsState {
  on: boolean
  running: boolean
  port: number
  error: 'port_taken' | 'listen_failed' | 'key_unavailable' | null
  apps: { name: string; connected: boolean; restart?: boolean; leftover?: boolean }[]
}

export const aiTools = {
  state: () => invoke<AiToolsState>('ai_tools_state'),
  enable: (on: boolean) => invoke<AiToolsState>('ai_tools_enable', { on }),
  copySetup: () => invoke<void>('ai_tools_copy_setup'),
}
