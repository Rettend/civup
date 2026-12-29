import type { AutosaveZipEntry, ZipEntry } from '@civup/civ6-save-metadata'
import { inflateRawSync } from 'node:zlib'
import {
  extractAutosaveTurn,
  listAutosaveZipEntries,
  MAX_CIV6_SAVE_UNCOMPRESSED_BYTES,
  parseZipEntries,
  readCiv6SaveTurn,
  readZipEntryData,
} from '@civup/civ6-save-metadata'

export interface CivupSaveFile {
  index: number
  saveName: string
  gameTurn: number | null
  /** Resolved turn, using the filename when the save header is missing. */
  turnFromName: number | null
  compressedSizeBytes: number | null
  uncompressedSizeBytes: number
  bytes: Uint8Array
}

export interface ExtractSaveFilesOptions {
  limit?: number | null
  captureNames?: ReadonlySet<string>
}

export function extractSaveFilesFromSourceBytes(
  source: string,
  bytes: Uint8Array,
  options: ExtractSaveFilesOptions = {},
): CivupSaveFile[] {
  return [...iterateSaveFilesFromSourceBytes(source, bytes, options)]
}

/** Inflates one save at a time rather than retaining every ZIP entry's bytes. */
export function* iterateSaveFilesFromSourceBytes(
  source: string,
  bytes: Uint8Array,
  options: ExtractSaveFilesOptions = {},
): Generator<CivupSaveFile> {
  if (isCiv6SavePath(source)) {
    if (bytes.byteLength > MAX_CIV6_SAVE_UNCOMPRESSED_BYTES)
      throw new Error('The save exceeds the local analysis size limit.')
    const gameTurn = readCiv6SaveTurn(bytes)
    yield {
      index: 0,
      saveName: source,
      gameTurn,
      turnFromName: gameTurn ?? extractAutosaveTurn(source),
      compressedSizeBytes: null,
      uncompressedSizeBytes: bytes.length,
      bytes,
    }
    return
  }

  const entries = listAutosaveZipEntries(bytes, recordingEntries(bytes, options.captureNames))
  const limit = normalizeLimit(options.limit)
  const selected = limit == null ? entries : entries.slice(0, limit)
  for (const [index, entry] of selected.entries()) yield buildSaveFile(bytes, entry, index)
}

export function recordingEntries(bytes: Uint8Array, names?: ReadonlySet<string>) {
  return parseZipEntries(bytes).filter(e => !e.directory && isCiv6SavePath(e.name) && (!names || names.has(e.name)))
}

export function pickSaveFile(files: readonly CivupSaveFile[], requestedTurn: number | null): CivupSaveFile | null {
  if (files.length === 0) return null
  if (requestedTurn == null) return files.at(-1) ?? null
  return files.find(file => file.turnFromName === requestedTurn) ?? null
}

export function readSaveEntry(zipBytes: Uint8Array, entry: ZipEntry) {
  if (
    entry.uncompressedSize > MAX_CIV6_SAVE_UNCOMPRESSED_BYTES ||
    entry.compressedSize > MAX_CIV6_SAVE_UNCOMPRESSED_BYTES
  )
    throw new Error('A save in the archive exceeds the local analysis size limit.')
  const bytes = readZipEntryData(zipBytes, entry, inflateRaw)
  if (bytes.byteLength !== entry.uncompressedSize)
    throw new Error('A save in the archive does not match its recorded size.')
  return bytes
}

function buildSaveFile(zipBytes: Uint8Array, entry: AutosaveZipEntry, index: number): CivupSaveFile {
  return {
    index,
    saveName: entry.name,
    gameTurn: entry.gameTurn,
    turnFromName: entry.turn,
    compressedSizeBytes: entry.compressedSize,
    uncompressedSizeBytes: entry.uncompressedSize,
    bytes: readSaveEntry(zipBytes, entry),
  }
}

function normalizeLimit(value: number | null | undefined): number | null {
  return value != null && Number.isSafeInteger(value) && value > 0 ? value : null
}

function isCiv6SavePath(value: string): boolean {
  return /\.Civ6Save$/i.test(value)
}

function inflateRaw(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(inflateRawSync(bytes, { maxOutputLength: MAX_CIV6_SAVE_UNCOMPRESSED_BYTES }))
}
