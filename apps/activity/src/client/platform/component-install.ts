import type { Installation } from './companion'

/** BGE installs beside the game's DLLs. Only adopting BGE files or backups that CivUp did not record needs consent. */
export function installAdoptsExistingFiles(installation: Installation | null | undefined) {
  return !!installation?.files.some(file => file.state === 'installed' || file.state === 'recorded_original')
}
