import { BlobReader, BlobWriter, ZipWriter } from '@zip.js/zip.js'

export interface AutosaveFolderFile {
  file: File
  relativePath: string
}

export async function zipAutosaveFolder(files: readonly AutosaveFolderFile[], fileName: string): Promise<File> {
  const zipWriter = new ZipWriter(new BlobWriter('application/zip'))
  const usedEntryNames = new Set<string>()

  for (const entry of files) {
    const entryName = dedupeZipEntryName(normalizeFolderUploadEntryPath(entry), usedEntryNames)
    await zipWriter.add(entryName, new BlobReader(entry.file), {
      lastModDate: Number.isFinite(entry.file.lastModified) ? new Date(entry.file.lastModified) : undefined,
    })
  }

  const blob = await zipWriter.close()
  return new File([blob], fileName, { type: 'application/zip', lastModified: Date.now() })
}

function normalizeFolderUploadEntryPath(entry: AutosaveFolderFile): string {
  const path = entry.relativePath || entry.file.name
  const segments = path
    .split(/[\\/]+/)
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0 && segment !== '.' && segment !== '..')

  return segments.length > 0 ? segments.join('/') : 'autosave-file'
}

function dedupeZipEntryName(entryName: string, usedEntryNames: Set<string>): string {
  if (!usedEntryNames.has(entryName)) {
    usedEntryNames.add(entryName)
    return entryName
  }

  const extensionIndex = entryName.lastIndexOf('.')
  const base = extensionIndex > 0 ? entryName.slice(0, extensionIndex) : entryName
  const extension = extensionIndex > 0 ? entryName.slice(extensionIndex) : ''
  let index = 2
  let candidate = `${base}_${index}${extension}`
  while (usedEntryNames.has(candidate)) {
    index += 1
    candidate = `${base}_${index}${extension}`
  }
  usedEntryNames.add(candidate)
  return candidate
}
