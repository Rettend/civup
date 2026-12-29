import { Inflate } from 'fflate'
import { readCiv6SaveTurn } from './save-metadata.ts'

const EOCD_SIGNATURE = 0x06054b50
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50
const ZIP64_SENTINEL_16 = 0xffff
const ZIP64_SENTINEL_32 = 0xffffffff
const MAX_EOCD_SEARCH_BYTES = 65_535 + 22
const ZIP_METHOD_STORE = 0
const ZIP_METHOD_DEFLATE = 8

export const MAX_AUTOSAVE_ZIP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024
export const MAX_AUTOSAVE_ZIP_ENTRY_COUNT = 4_096
export const MAX_AUTOSAVE_ZIP_CENTRAL_DIRECTORY_BYTES = 8 * 1024 * 1024
export const MAX_CIV6_SAVE_COMPRESSED_BYTES = 64 * 1024 * 1024
export const MAX_CIV6_SAVE_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
export const DEFAULT_ZIP_ENTRY_RANGE_CHUNK_BYTES = 8 * 1024 * 1024
export const MAX_ZIP_ENTRY_RANGE_CHUNK_BYTES = 8 * 1024 * 1024
const INFLATE_PUSH_CHUNK_BYTES = 4 * 1024
const SAVE_HEADER_PREFIX_BYTES = 256 * 1024

export interface ZipEntry {
  name: string
  directory: boolean
  compressedSize: number
  uncompressedSize: number
  compressionMethod: number
  localHeaderOffset: number
}

export interface AutosaveZipEntry extends ZipEntry {
  gameTurn: number | null
  turn: number | null
}

export type InflateRaw = (bytes: Uint8Array) => Uint8Array

export interface ZipByteReader {
  size: number
  read: (offset: number, length: number) => Promise<Uint8Array>
}

export interface AutosaveZipIndex {
  zipEntryCount: number
  saveCount: number
  maxTurn: number | null
  latestSaveName: string | null
  latestSaveTurn: number | null
  latestSaveCompressedSizeBytes: number | null
  latestSaveUncompressedSizeBytes: number | null
  missingTurnEstimate: number | null
  saveEntries?: AutosaveZipEntry[]
}

export interface AutosaveZipIndexOptions {
  includeEntries?: boolean
}

export interface ZipParseLimits {
  maxEntries?: number
  maxCentralDirectoryBytes?: number
}

export interface ZipEntryReadLimits {
  maxCompressedSizeBytes?: number
  maxUncompressedSizeBytes?: number
  rangeChunkSizeBytes?: number
}

interface EndOfCentralDirectory {
  totalEntries: number
  centralDirectorySize: number
  centralDirectoryOffset: number
}

export function parseAutosaveZipIndex(bytes: Uint8Array, options: AutosaveZipIndexOptions = {}): AutosaveZipIndex {
  const zipEntries = parseZipEntries(bytes)
  return createAutosaveZipIndex(zipEntries.length, listAutosaveZipEntries(bytes, zipEntries), options)
}

export async function parseAutosaveZipIndexFromReader(
  reader: ZipByteReader,
  options: AutosaveZipIndexOptions = {},
): Promise<AutosaveZipIndex> {
  const zipEntries = await parseZipEntriesFromReader(reader)
  const saves: AutosaveZipEntry[] = []
  for (const entry of zipEntries.filter(isSaveEntry)) {
    let turn: number | null = null
    try {
      validateSaveSize(entry)
      const dataOffset = await getZipEntryDataOffsetFromReader(reader, entry)
      const prefix = await readZipRange(
        reader,
        dataOffset,
        Math.min(entry.compressedSize, SAVE_HEADER_PREFIX_BYTES),
        'save header',
      )
      turn = readCiv6SaveTurn(readZipEntryPrefix(prefix, entry))
      if (turn == null && (entry.uncompressedSize > SAVE_HEADER_PREFIX_BYTES || prefix.length < entry.compressedSize))
        turn = readCiv6SaveTurn(await readZipEntryDataFromReader(reader, entry))
    } catch {
      // The upload can still be indexed by name when a save header cannot be read.
    }
    saves.push({ ...entry, gameTurn: turn, turn: turn ?? extractAutosaveTurn(entry.name) })
  }
  return createAutosaveZipIndex(zipEntries.length, orderSaveEntries(saves), options)
}

function createAutosaveZipIndex(
  zipEntryCount: number,
  saveEntries: AutosaveZipEntry[],
  options: AutosaveZipIndexOptions = {},
): AutosaveZipIndex {
  const latestSave = saveEntries.at(-1)
  const maxTurn = latestSave?.turn ?? null

  const result: AutosaveZipIndex = {
    zipEntryCount,
    saveCount: saveEntries.length,
    maxTurn,
    latestSaveName: latestSave?.name ?? null,
    latestSaveTurn: latestSave?.turn ?? null,
    latestSaveCompressedSizeBytes: latestSave?.compressedSize ?? null,
    latestSaveUncompressedSizeBytes: latestSave?.uncompressedSize ?? null,
    missingTurnEstimate: maxTurn == null ? null : Math.max(0, maxTurn - saveEntries.length),
  }

  if (options.includeEntries) result.saveEntries = saveEntries
  return result
}

export function listAutosaveZipEntries(bytes: Uint8Array, entries = parseZipEntries(bytes)): AutosaveZipEntry[] {
  const saves: AutosaveZipEntry[] = []
  for (const entry of entries.filter(isSaveEntry)) {
    let turn: number | null = null
    try {
      validateSaveSize(entry)
      const offset = getZipEntryDataOffset(bytes, entry)
      ensureRange(bytes, offset, entry.compressedSize, 'zip entry data')
      const compressed = bytes.subarray(offset, offset + entry.compressedSize)
      if (entry.compressionMethod === ZIP_METHOD_STORE) {
        turn = readCiv6SaveTurn(compressed)
      } else {
        turn = readCiv6SaveTurn(readZipEntryPrefix(compressed, entry))
        if (turn == null && entry.uncompressedSize > SAVE_HEADER_PREFIX_BYTES)
          turn = readCiv6SaveTurn(inflateZipEntryPrefix(compressed, entry.uncompressedSize))
      }
    } catch {
      // Keep filename fallback behavior for entries with unreadable headers.
    }
    saves.push({ ...entry, gameTurn: turn, turn: turn ?? extractAutosaveTurn(entry.name) })
  }
  return orderSaveEntries(saves)
}

function isSaveEntry(entry: ZipEntry): boolean {
  return !entry.directory && /\.Civ6Save$/i.test(entry.name)
}

function validateSaveSize(entry: ZipEntry): void {
  if (
    entry.compressedSize > MAX_CIV6_SAVE_COMPRESSED_BYTES ||
    entry.uncompressedSize > MAX_CIV6_SAVE_UNCOMPRESSED_BYTES
  )
    throw new Error('Save exceeds the size limit')
}

function orderSaveEntries(entries: AutosaveZipEntry[]): AutosaveZipEntry[] {
  // Local header offsets give the order the saves were written to the archive.
  entries.sort(compareSaveEntries)
  return entries.filter((entry, index) => entry.turn == null || entry.turn !== entries[index + 1]?.turn)
}

function readZipEntryPrefix(compressed: Uint8Array, entry: ZipEntry): Uint8Array {
  if (entry.compressionMethod === ZIP_METHOD_STORE) return compressed.subarray(0, SAVE_HEADER_PREFIX_BYTES)
  if (entry.compressionMethod !== ZIP_METHOD_DEFLATE) throw new Error('Unsupported zip compression method')
  return inflateZipEntryPrefix(compressed, Math.min(SAVE_HEADER_PREFIX_BYTES, entry.uncompressedSize))
}

function inflateZipEntryPrefix(compressed: Uint8Array, prefixSize: number): Uint8Array {
  const prefix = new Uint8Array(prefixSize)
  let written = 0
  const inflate = new Inflate(chunk => {
    const part = chunk.subarray(0, prefix.length - written)
    prefix.set(part, written)
    written += part.length
  })
  for (let offset = 0; offset < compressed.length && written < prefix.length; offset += INFLATE_PUSH_CHUNK_BYTES) {
    const end = Math.min(compressed.length, offset + INFLATE_PUSH_CHUNK_BYTES)
    // The compressed input itself may be a prefix, so do not mark it final.
    inflate.push(compressed.subarray(offset, end))
  }
  return prefix.subarray(0, written)
}

export function readZipEntryData(bytes: Uint8Array, entry: ZipEntry, inflateRaw?: InflateRaw): Uint8Array {
  const dataOffset = getZipEntryDataOffset(bytes, entry)
  ensureRange(bytes, dataOffset, entry.compressedSize, 'zip entry data')
  const compressed = bytes.subarray(dataOffset, dataOffset + entry.compressedSize)

  return inflateZipEntryData(compressed, entry, inflateRaw)
}

export async function readZipEntryDataFromReader(
  reader: ZipByteReader,
  entry: ZipEntry,
  limits: ZipEntryReadLimits = {},
): Promise<Uint8Array> {
  const maxCompressedSizeBytes = limits.maxCompressedSizeBytes ?? MAX_CIV6_SAVE_COMPRESSED_BYTES
  const maxUncompressedSizeBytes = limits.maxUncompressedSizeBytes ?? MAX_CIV6_SAVE_UNCOMPRESSED_BYTES
  const rangeChunkSizeBytes = limits.rangeChunkSizeBytes ?? DEFAULT_ZIP_ENTRY_RANGE_CHUNK_BYTES
  validateByteLimit(maxCompressedSizeBytes, 'compressed zip entry limit')
  validateByteLimit(maxUncompressedSizeBytes, 'uncompressed zip entry limit')
  validateRangeChunkSize(rangeChunkSizeBytes)
  if (entry.compressedSize > maxCompressedSizeBytes) {
    throw new Error(`Zip entry compressed size exceeds ${maxCompressedSizeBytes} bytes`)
  }
  if (entry.uncompressedSize > maxUncompressedSizeBytes) {
    throw new Error(`Zip entry uncompressed size exceeds ${maxUncompressedSizeBytes} bytes`)
  }

  const dataOffset = await getZipEntryDataOffsetFromReader(reader, entry)

  if (entry.compressionMethod === ZIP_METHOD_STORE) {
    if (entry.compressedSize !== entry.uncompressedSize)
      throw new Error('Stored zip entry size does not match its declaration')
    return readStoredZipEntryFromReader(reader, dataOffset, entry.uncompressedSize, rangeChunkSizeBytes)
  }
  if (entry.compressionMethod !== ZIP_METHOD_DEFLATE) {
    throw new Error(`Unsupported zip compression method ${entry.compressionMethod}`)
  }

  return inflateZipEntryFromReader(reader, dataOffset, entry, rangeChunkSizeBytes)
}

async function getZipEntryDataOffsetFromReader(reader: ZipByteReader, entry: ZipEntry): Promise<number> {
  const localHeader = await readZipRange(reader, entry.localHeaderOffset, 30, 'local file header')
  return entry.localHeaderOffset + readZipLocalHeaderLength(localHeader, entry.localHeaderOffset)
}

function inflateZipEntryData(compressed: Uint8Array, entry: ZipEntry, inflateRaw?: InflateRaw): Uint8Array {
  if (entry.compressionMethod === ZIP_METHOD_STORE) return compressed.slice()
  if (entry.compressionMethod === ZIP_METHOD_DEFLATE) {
    if (!inflateRaw) throw new Error('Zip entry is deflated, but no inflateRaw function was provided')
    return inflateRaw(compressed)
  }

  throw new Error(`Unsupported zip compression method ${entry.compressionMethod}`)
}

export function parseZipEntries(bytes: Uint8Array, limits: ZipParseLimits = {}): ZipEntry[] {
  const eocd = findEndOfCentralDirectory(bytes)
  validateCentralDirectoryLimits(eocd, limits)
  const centralDirectory = bytes.subarray(
    eocd.centralDirectoryOffset,
    eocd.centralDirectoryOffset + eocd.centralDirectorySize,
  )
  return parseZipEntriesFromCentralDirectory(centralDirectory, eocd)
}

export async function parseZipEntriesFromReader(
  reader: ZipByteReader,
  limits: ZipParseLimits = {},
): Promise<ZipEntry[]> {
  const eocd = await findEndOfCentralDirectoryFromReader(reader)
  validateCentralDirectoryLimits(eocd, limits)
  const centralDirectory = await readZipRange(
    reader,
    eocd.centralDirectoryOffset,
    eocd.centralDirectorySize,
    'central directory',
  )
  return parseZipEntriesFromCentralDirectory(centralDirectory, eocd)
}

async function readStoredZipEntryFromReader(
  reader: ZipByteReader,
  dataOffset: number,
  size: number,
  rangeChunkSizeBytes: number,
): Promise<Uint8Array> {
  const output = new Uint8Array(size)
  let offset = 0
  while (offset < size) {
    const length = Math.min(rangeChunkSizeBytes, size - offset)
    output.set(await readZipRange(reader, dataOffset + offset, length, 'zip entry data'), offset)
    offset += length
  }
  return output
}

async function inflateZipEntryFromReader(
  reader: ZipByteReader,
  dataOffset: number,
  entry: ZipEntry,
  rangeChunkSizeBytes: number,
): Promise<Uint8Array> {
  const output = new Uint8Array(entry.uncompressedSize)
  let outputOffset = 0
  const inflate = new Inflate(chunk => {
    if (outputOffset + chunk.length > entry.uncompressedSize) {
      throw new Error('Inflated zip entry exceeds its declared uncompressed size')
    }
    output.set(chunk, outputOffset)
    outputOffset += chunk.length
  })

  let compressedOffset = 0
  while (compressedOffset < entry.compressedSize) {
    const rangeLength = Math.min(rangeChunkSizeBytes, entry.compressedSize - compressedOffset)
    const range = await readZipRange(reader, dataOffset + compressedOffset, rangeLength, 'zip entry data')
    let rangeOffset = 0
    while (rangeOffset < range.length) {
      const pushLength = Math.min(INFLATE_PUSH_CHUNK_BYTES, range.length - rangeOffset)
      rangeOffset += pushLength
      const final = compressedOffset + rangeOffset === entry.compressedSize
      inflate.push(range.subarray(rangeOffset - pushLength, rangeOffset), final)
    }
    compressedOffset += rangeLength
  }
  if (entry.compressedSize === 0) inflate.push(new Uint8Array(), true)
  if (outputOffset !== entry.uncompressedSize) {
    throw new Error(`Inflated zip entry size ${outputOffset} does not match declared size ${entry.uncompressedSize}`)
  }
  return output
}

function validateCentralDirectoryLimits(eocd: EndOfCentralDirectory, limits: ZipParseLimits): void {
  const maxEntries = limits.maxEntries ?? MAX_AUTOSAVE_ZIP_ENTRY_COUNT
  const maxCentralDirectoryBytes = limits.maxCentralDirectoryBytes ?? MAX_AUTOSAVE_ZIP_CENTRAL_DIRECTORY_BYTES
  validateByteLimit(maxEntries, 'zip entry count limit')
  validateByteLimit(maxCentralDirectoryBytes, 'zip central directory limit')
  if (eocd.totalEntries > maxEntries) throw new Error(`Zip contains more than ${maxEntries} entries`)
  if (eocd.centralDirectorySize > maxCentralDirectoryBytes) {
    throw new Error(`Zip central directory exceeds ${maxCentralDirectoryBytes} bytes`)
  }
}

function validateByteLimit(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${label} ${value}`)
}

function validateRangeChunkSize(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_ZIP_ENTRY_RANGE_CHUNK_BYTES) {
    throw new Error(`Zip entry range chunk size must be between 1 and ${MAX_ZIP_ENTRY_RANGE_CHUNK_BYTES} bytes`)
  }
}

function parseZipEntriesFromCentralDirectory(bytes: Uint8Array, eocd: EndOfCentralDirectory): ZipEntry[] {
  const entries: ZipEntry[] = []
  let totalUncompressedBytes = 0
  let offset = 0
  const endOffset = eocd.centralDirectorySize

  for (let index = 0; index < eocd.totalEntries; index += 1) {
    ensureRange(bytes, offset, 46, 'central directory header')
    const absoluteOffset = eocd.centralDirectoryOffset + offset
    if (readUint32(bytes, offset) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new Error(`Invalid central directory signature at offset ${absoluteOffset}`)
    }

    const flags = readUint16(bytes, offset + 8)
    const compressionMethod = readUint16(bytes, offset + 10)
    const compressedSize = readUint32(bytes, offset + 20)
    const uncompressedSize = readUint32(bytes, offset + 24)
    totalUncompressedBytes += uncompressedSize
    if (totalUncompressedBytes > MAX_AUTOSAVE_ZIP_UNCOMPRESSED_BYTES)
      throw new Error(`Zip uncompressed size exceeds ${MAX_AUTOSAVE_ZIP_UNCOMPRESSED_BYTES} bytes`)
    const fileNameLength = readUint16(bytes, offset + 28)
    const extraLength = readUint16(bytes, offset + 30)
    const commentLength = readUint16(bytes, offset + 32)
    const localHeaderOffset = readUint32(bytes, offset + 42)
    const fileNameOffset = offset + 46
    const nextOffset = fileNameOffset + fileNameLength + extraLength + commentLength

    ensureRange(bytes, fileNameOffset, fileNameLength, 'central directory file name')
    if (nextOffset > endOffset) throw new Error('Central directory entry exceeds declared directory size')

    const name = decodeZipFileName(
      bytes.subarray(fileNameOffset, fileNameOffset + fileNameLength),
      Boolean(flags & 0x0800),
    )
    entries.push({
      name,
      directory: name.endsWith('/'),
      compressedSize,
      uncompressedSize,
      compressionMethod,
      localHeaderOffset,
    })
    offset = nextOffset
  }

  return entries
}

async function findEndOfCentralDirectoryFromReader(reader: ZipByteReader): Promise<EndOfCentralDirectory> {
  const length = Math.min(reader.size, MAX_EOCD_SEARCH_BYTES)
  const offset = reader.size - length
  const bytes = await readZipRange(reader, offset, length, 'zip end')
  return findEndOfCentralDirectory(bytes, offset, reader.size)
}

function findEndOfCentralDirectory(bytes: Uint8Array, baseOffset = 0, fileSize = bytes.length): EndOfCentralDirectory {
  const minOffset = Math.max(0, bytes.length - MAX_EOCD_SEARCH_BYTES)
  for (let offset = bytes.length - 22; offset >= minOffset; offset -= 1) {
    if (readUint32(bytes, offset) !== EOCD_SIGNATURE) continue

    const commentLength = readUint16(bytes, offset + 20)
    const endOffset = baseOffset + offset + 22 + commentLength
    if (offset + 22 + commentLength > bytes.length || endOffset > fileSize) continue

    const diskNumber = readUint16(bytes, offset + 4)
    const centralDirectoryDisk = readUint16(bytes, offset + 6)
    const totalEntriesOnDisk = readUint16(bytes, offset + 8)
    const totalEntries = readUint16(bytes, offset + 10)
    const centralDirectorySize = readUint32(bytes, offset + 12)
    const centralDirectoryOffset = readUint32(bytes, offset + 16)

    if (diskNumber !== 0 || centralDirectoryDisk !== 0) {
      throw new Error('Multi-disk zip files are not supported')
    }
    if (
      totalEntries === ZIP64_SENTINEL_16 ||
      totalEntriesOnDisk === ZIP64_SENTINEL_16 ||
      centralDirectorySize === ZIP64_SENTINEL_32 ||
      centralDirectoryOffset === ZIP64_SENTINEL_32
    ) {
      throw new Error('Zip64 files are not supported yet')
    }
    if (totalEntries !== totalEntriesOnDisk) throw new Error('Multi-disk zip entry counts are not supported')
    if (centralDirectoryOffset + centralDirectorySize > fileSize) throw new Error('Central directory exceeds file size')

    return {
      totalEntries,
      centralDirectorySize,
      centralDirectoryOffset,
    }
  }

  throw new Error('Could not find zip central directory')
}

async function readZipRange(reader: ZipByteReader, offset: number, length: number, label: string): Promise<Uint8Array> {
  ensureReaderRange(reader.size, offset, length, label)
  if (length === 0) return new Uint8Array()

  const bytes = await reader.read(offset, length)
  if (bytes.length !== length) {
    throw new Error(`Could not read complete ${label} range ${offset}:${offset + length}`)
  }
  return bytes
}

function ensureReaderRange(size: number, offset: number, length: number, label: string) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error(`Invalid zip reader size ${size}`)
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > size
  ) {
    throw new Error(`Invalid ${label} range ${offset}:${offset + length}`)
  }
}

export function extractAutosaveTurn(name: string): number | null {
  const baseName = name.split(/[\\/]/).at(-1) ?? name
  const stem = baseName.replace(/\.Civ6Save$/i, '')
  if (/^[a-f0-9]{64}$/i.test(stem)) return null
  const matches = [...stem.matchAll(/\d+/g)]
  const value = matches.at(-1)?.[0]
  if (!value) return null

  const parsed = Number.parseInt(value, 10)
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null
}

function getZipEntryDataOffset(bytes: Uint8Array, entry: ZipEntry): number {
  const offset = entry.localHeaderOffset
  ensureRange(bytes, offset, 30, 'local file header')
  return offset + readZipLocalHeaderLength(bytes.subarray(offset, offset + 30), offset)
}

function readZipLocalHeaderLength(header: Uint8Array, offset: number): number {
  if (readUint32(header, 0) !== LOCAL_FILE_HEADER_SIGNATURE)
    throw new Error(`Invalid local file header signature at offset ${offset}`)
  return 30 + readUint16(header, 26) + readUint16(header, 28)
}

function compareSaveEntries(left: AutosaveZipEntry, right: AutosaveZipEntry): number {
  if (left.turn != null && right.turn != null)
    return left.turn - right.turn || left.localHeaderOffset - right.localHeaderOffset
  if (left.turn != null && right.turn == null) return 1
  if (left.turn == null && right.turn != null) return -1
  return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: 'base' })
}

function decodeZipFileName(bytes: Uint8Array, utf8: boolean): string {
  if (utf8) return new TextDecoder('utf-8').decode(bytes)
  return new TextDecoder('utf-8').decode(bytes)
}

function readUint16(bytes: Uint8Array, offset: number): number {
  ensureRange(bytes, offset, 2, 'uint16')
  const first = bytes[offset]
  const second = bytes[offset + 1]
  if (first == null || second == null) throw new Error(`Unexpected end of buffer at offset ${offset}`)
  return first | (second << 8)
}

function readUint32(bytes: Uint8Array, offset: number): number {
  ensureRange(bytes, offset, 4, 'uint32')
  const first = bytes[offset]
  const second = bytes[offset + 1]
  const third = bytes[offset + 2]
  const fourth = bytes[offset + 3]
  if (first == null || second == null || third == null || fourth == null)
    throw new Error(`Unexpected end of buffer at offset ${offset}`)
  return (first | (second << 8) | (third << 16) | (fourth << 24)) >>> 0
}

function ensureRange(bytes: Uint8Array, offset: number, length: number, label: string) {
  if (offset < 0 || length < 0 || offset + length > bytes.length) {
    throw new Error(`Invalid ${label} range ${offset}:${offset + length}`)
  }
}
