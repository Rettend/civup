import type { ZipByteReader, ZipEntry } from './zip-index.ts'
import { describe, expect, test } from 'bun:test'
import { deflateSync, zipSync } from 'fflate'
import {
  DEFAULT_ZIP_ENTRY_RANGE_CHUNK_BYTES,
  MAX_AUTOSAVE_ZIP_ENTRY_COUNT,
  MAX_AUTOSAVE_ZIP_UNCOMPRESSED_BYTES,
  MAX_CIV6_SAVE_COMPRESSED_BYTES,
  MAX_CIV6_SAVE_UNCOMPRESSED_BYTES,
  parseAutosaveZipIndex,
  parseAutosaveZipIndexFromReader,
  parseZipEntries,
  readZipEntryDataFromReader,
  ZipReadBudget,
} from './zip-index.ts'

describe('bounded zip metadata reads', () => {
  test('finds the latest turn from deflated headers and uses filenames only for unreadable saves', async () => {
    const firstLatestName = `captures/${'f'.repeat(62)}01.Civ6Save`
    const laterLatestName = `captures/${'a'.repeat(62)}02.Civ6Save`
    const earlyName = `captures/${'c'.repeat(62)}99.Civ6Save`
    const bytes = zipSync({
      [firstLatestName]: saveHeader(12),
      [earlyName]: saveHeader(2),
      'AutoSave_07.Civ6Save': Uint8Array.of(0),
      [laterLatestName]: saveHeader(12),
    })
    const index = await parseAutosaveZipIndexFromReader(createReader(bytes), { includeEntries: true })
    expect(index).toEqual(parseAutosaveZipIndex(bytes, { includeEntries: true }))
    expect(index.latestSaveName).toBe(laterLatestName)
    expect(index.maxTurn).toBe(12)
    expect(index.zipEntryCount).toBe(4)
    expect(index.saveEntries?.map(entry => [entry.turn, entry.gameTurn])).toEqual([
      [2, 2],
      [7, null],
      [12, 12],
    ])
  })

  test('rejects excessive central-directory entry counts before reading entries', () => {
    const bytes = new Uint8Array(22)
    writeUint32(bytes, 0, 0x06054b50)
    writeUint16(bytes, 8, MAX_AUTOSAVE_ZIP_ENTRY_COUNT + 1)
    writeUint16(bytes, 10, MAX_AUTOSAVE_ZIP_ENTRY_COUNT + 1)

    expect(() => parseZipEntries(bytes)).toThrow(`Zip contains more than ${MAX_AUTOSAVE_ZIP_ENTRY_COUNT} entries`)
  })

  test('counts every entry before reading save headers, including files outside the save list', async () => {
    const saves = MAX_AUTOSAVE_ZIP_UNCOMPRESSED_BYTES / MAX_CIV6_SAVE_UNCOMPRESSED_BYTES
    const files: Record<string, Uint8Array> = {}
    for (let i = 0; i < saves; i++) files[`turn-${i}.Civ6Save`] = new Uint8Array()
    files['notes.txt'] = new Uint8Array()
    const bytes = zipSync(files, { level: 0 })
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    let offset = view.getUint32(bytes.length - 6, true)
    for (let i = 0; i < saves; i++) {
      writeUint32(bytes, offset + 24, MAX_CIV6_SAVE_UNCOMPRESSED_BYTES)
      offset += 46 + view.getUint16(offset + 28, true)
    }
    expect(parseZipEntries(bytes)).toHaveLength(saves + 1)
    writeUint32(bytes, offset + 24, 1)
    const error = `Zip uncompressed size exceeds ${MAX_AUTOSAVE_ZIP_UNCOMPRESSED_BYTES} bytes`
    expect(() => parseAutosaveZipIndex(bytes)).toThrow(error)
    const reads: Array<{ offset: number; length: number }> = []
    await expect(parseAutosaveZipIndexFromReader(createReader(bytes, reads))).rejects.toThrow(error)
    expect(reads).toHaveLength(2)
  })

  test('stops indexing on the first save that expands past its declared length', async () => {
    const bytes = zipSync({
      'turn1.Civ6Save': saveHeader(1),
      'turn2.Civ6Save': saveHeader(2),
    })
    const [first, second] = parseZipEntries(bytes)
    const directory = new DataView(bytes.buffer, bytes.byteOffset).getUint32(bytes.length - 6, true)
    for (const size of [0, 1]) {
      writeUint32(bytes, first!.localHeaderOffset + 22, size)
      writeUint32(bytes, directory + 24, size)
      const error = 'Inflated zip entry exceeds its declared uncompressed size'
      expect(() => parseAutosaveZipIndex(bytes)).toThrow(error)
      const reads: Array<{ offset: number; length: number }> = []
      await expect(parseAutosaveZipIndexFromReader(createReader(bytes, reads))).rejects.toThrow(error)
      expect(reads.some(read => read.offset === second!.localHeaderOffset)).toBe(false)
    }
  })

  test('charges stored and deflated output across indexing and reading the latest save', async () => {
    const bytes = zipSync({
      'turn1.Civ6Save': [saveHeader(1), { level: 0 }],
      'turn2.Civ6Save': saveHeader(2),
    })
    for (const remaining of [127, 128, 192]) {
      const budget = new ZipReadBudget()
      budget.consume(MAX_AUTOSAVE_ZIP_UNCOMPRESSED_BYTES - remaining)
      const reader = { ...createReader(bytes), budget }
      const result = parseAutosaveZipIndexFromReader(reader, { includeEntries: true })
      if (remaining < 128) {
        await expect(result).rejects.toThrow('Zip uncompressed size exceeds')
        continue
      }
      const latest = (await result).saveEntries!.at(-1)!
      const data = readZipEntryDataFromReader(reader, latest)
      if (remaining === 128) await expect(data).rejects.toThrow('Zip uncompressed size exceeds')
      else expect(await data).toEqual(saveHeader(2))
    }
  })

  test('continues past the prefix without charging its output twice', async () => {
    const save = new Uint8Array(300_000)
    save.set(saveHeader(0).subarray(0, 4))
    save.set(saveHeader(12), 290_000)
    const bytes = zipSync({ 'save.Civ6Save': save })
    const budget = new ZipReadBudget()
    budget.consume(MAX_AUTOSAVE_ZIP_UNCOMPRESSED_BYTES - save.length)
    const index = await parseAutosaveZipIndexFromReader({ ...createReader(bytes), budget })
    expect(index.maxTurn).toBe(12)
    expect(index).toEqual(parseAutosaveZipIndex(bytes))
  })

  test('rejects a stored entry longer than its recorded size', async () => {
    const bytes = zipSync({ 'save.Civ6Save': saveHeader(4) }, { level: 0 })
    const directory = new DataView(bytes.buffer, bytes.byteOffset).getUint32(bytes.length - 6, true)
    writeUint32(bytes, directory + 24, 1)
    expect(() => parseAutosaveZipIndex(bytes)).toThrow('Stored zip entry')
    await expect(parseAutosaveZipIndexFromReader(createReader(bytes))).rejects.toThrow('Stored zip entry')
  })

  test('checks local headers and data against neighboring entries and the directory', async () => {
    const original = zipSync({ 'notes.txt': Uint8Array.of(1), 'turn.Civ6Save': saveHeader(8) })
    const directory = new DataView(original.buffer, original.byteOffset).getUint32(original.length - 6, true)
    const second = directory + 46 + 'notes.txt'.length
    for (const change of [
      (bytes: Uint8Array) => writeUint32(bytes, second + 42, 0),
      (bytes: Uint8Array) => writeUint16(bytes, 28, 1),
      (bytes: Uint8Array) => writeUint32(bytes, second + 20, 1000),
    ]) {
      const bytes = original.slice()
      change(bytes)
      expect(() => parseZipEntries(bytes)).toThrow('overlap')
      await expect(parseAutosaveZipIndexFromReader(createReader(bytes))).rejects.toThrow('overlap')
    }
  })

  test('rejects an oversized declared save before reading compressed data', async () => {
    const reader = createReader(new Uint8Array(0))
    const entry = createEntry({ uncompressedSize: MAX_CIV6_SAVE_UNCOMPRESSED_BYTES + 1 })

    await expect(readZipEntryDataFromReader(reader, entry)).rejects.toThrow(
      `Zip entry uncompressed size exceeds ${MAX_CIV6_SAVE_UNCOMPRESSED_BYTES} bytes`,
    )
  })

  test('stops a deflate stream whose actual output exceeds its declaration', async () => {
    const original = new Uint8Array(64 * 1024)
    const compressed = deflateSync(original, { level: 9 })
    const reader = createReader(withLocalHeader(compressed))
    const entry = createEntry({ compressedSize: compressed.length, uncompressedSize: 32 })

    await expect(readZipEntryDataFromReader(reader, entry)).rejects.toThrow(
      'Inflated zip entry exceeds its declared uncompressed size',
    )
  })

  test('reads a legitimate deflated save at its exact declared size', async () => {
    const original = new TextEncoder().encode('CIV6'.repeat(4_096))
    const compressed = deflateSync(original)
    const reader = createReader(withLocalHeader(compressed))
    const entry = createEntry({ compressedSize: compressed.length, uncompressedSize: original.length })

    expect(await readZipEntryDataFromReader(reader, entry)).toEqual(original)
  })

  test('reads stored saves incrementally with a practical bounded default operation count', async () => {
    const size = DEFAULT_ZIP_ENTRY_RANGE_CHUNK_BYTES * 2 + 123
    const reads: Array<{ offset: number; length: number }> = []
    const reader = createReader(withLocalHeader(new Uint8Array(size)), reads)
    const entry = createEntry({
      compressedSize: size,
      uncompressedSize: size,
      compressionMethod: 0,
    })

    expect((await readZipEntryDataFromReader(reader, entry)).length).toBe(size)
    const dataReads = reads.slice(1)
    expect(dataReads.map(read => read.length)).toEqual([
      DEFAULT_ZIP_ENTRY_RANGE_CHUNK_BYTES,
      DEFAULT_ZIP_ENTRY_RANGE_CHUNK_BYTES,
      123,
    ])
    expect(dataReads.every(read => read.length <= DEFAULT_ZIP_ENTRY_RANGE_CHUNK_BYTES)).toBe(true)
    expect(Math.ceil(MAX_CIV6_SAVE_COMPRESSED_BYTES / DEFAULT_ZIP_ENTRY_RANGE_CHUNK_BYTES)).toBe(8)
  })

  test('supports a smaller configured range chunk without changing output bounds', async () => {
    const rangeChunkSizeBytes = 1024 * 1024
    const size = rangeChunkSizeBytes * 2 + 7
    const reads: Array<{ offset: number; length: number }> = []
    const reader = createReader(withLocalHeader(new Uint8Array(size)), reads)
    const entry = createEntry({ compressedSize: size, uncompressedSize: size, compressionMethod: 0 })

    expect((await readZipEntryDataFromReader(reader, entry, { rangeChunkSizeBytes })).length).toBe(size)
    expect(reads.slice(1).map(read => read.length)).toEqual([rangeChunkSizeBytes, rangeChunkSizeBytes, 7])
  })
})

function saveHeader(turn: number): Uint8Array {
  const bytes = new Uint8Array(64)
  bytes.set(new TextEncoder().encode('CIV6'))
  writeUint32(bytes, 4, 0x05d9b099)
  writeUint32(bytes, 8, 2)
  writeUint32(bytes, 24, 0xbde62c9d)
  writeUint32(bytes, 28, 2)
  writeUint32(bytes, 40, turn)
  writeUint32(bytes, 44, 0x00010000)
  return bytes
}

function createEntry(overrides: Partial<ZipEntry>): ZipEntry {
  return {
    name: 'AutoSave_001.Civ6Save',
    directory: false,
    compressedSize: 0,
    uncompressedSize: 0,
    compressionMethod: 8,
    localHeaderOffset: 0,
    ...overrides,
  }
}

function withLocalHeader(compressed: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(30 + compressed.length)
  writeUint32(bytes, 0, 0x04034b50)
  bytes.set(compressed, 30)
  return bytes
}

function createReader(bytes: Uint8Array, reads: Array<{ offset: number; length: number }> = []): ZipByteReader {
  return {
    size: bytes.length,
    async read(offset, length) {
      reads.push({ offset, length })
      return bytes.slice(offset, offset + length)
    },
  }
}

function writeUint16(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >>> 8) & 0xff
}

function writeUint32(bytes: Uint8Array, offset: number, value: number): void {
  bytes[offset] = value & 0xff
  bytes[offset + 1] = (value >>> 8) & 0xff
  bytes[offset + 2] = (value >>> 16) & 0xff
  bytes[offset + 3] = (value >>> 24) & 0xff
}
