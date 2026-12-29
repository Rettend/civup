import { expect, test } from 'bun:test'
import { constants, deflateSync } from 'node:zlib'
import { parseCivReplaySavePackets } from './packet.ts'

test('bounds a save payload internally even when the outer save is small', () => {
  const bytes = savePacket([], 4096)
  expect(bytes.length).toBeLessThan(256)
  expect(() => parseCivReplaySavePackets(bytes, { maxInflatedBlobBytes: 1024 })).toThrow()
  expect(parseCivReplaySavePackets(bytes).stateBlob.inflatedSizeBytes).toBe(4096)
})

test('bounds the total retained inflation across separate valid blobs', () => {
  const bytes = savePacket([700, 700], 700)
  expect(() => parseCivReplaySavePackets(bytes, { maxInflatedBlobBytes: 1024, maxTotalInflatedBytes: 1500 })).toThrow()
  expect(
    parseCivReplaySavePackets(bytes, { maxInflatedBlobBytes: 1024, maxTotalInflatedBytes: 2200 }).compressedBlobs.map(
      blob => blob.bytes.length,
    ),
  ).toEqual([700, 700, 700])
})

test('bounds compressed-blob metadata even when inflated payloads are empty', () => {
  expect(() =>
    parseCivReplaySavePackets(
      savePacket(
        Array.from({ length: 256 }, () => 0),
        1,
      ),
    ),
  ).toThrow('size limit')
})

function savePacket(auxiliary: number[], stateSize: number) {
  const u32 = (number: number) => {
    const bytes = Buffer.alloc(4)
    bytes.writeUInt32LE(number)
    return bytes
  }
  const compressed = (size: number) => deflateSync(Buffer.alloc(size), { finishFlush: constants.Z_SYNC_FLUSH })
  const entries = auxiliary.map(size => {
    const payload = compressed(size)
    const header = Buffer.alloc(16)
    header.writeUInt32LE(24, 4)
    header.writeUIntLE(payload.length + 12, 8, 3)
    return Buffer.concat([header, Buffer.alloc(12), payload])
  })
  return Buffer.concat([
    Buffer.from('CIV6'),
    u32(0),
    u32(entries.length),
    ...entries,
    Buffer.alloc(40),
    compressed(stateSize),
    u32(2),
  ])
}
