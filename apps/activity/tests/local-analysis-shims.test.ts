import * as nodeCrypto from 'node:crypto'
import * as nodeZlib from 'node:zlib'
import { unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'
import { zipFolderFiles } from '~/client/client/local-analysis/folder-zip'
import { createHash } from '~/client/client/local-analysis/shims/crypto'
import { join } from '~/client/client/local-analysis/shims/path'
import { constants, inflateRawSync, inflateSync } from '~/client/client/local-analysis/shims/zlib'

function sampleBytes(length: number, seed = 7): Uint8Array {
  const bytes = new Uint8Array(length)
  let state = seed
  for (let index = 0; index < length; index += 1) {
    state = (state * 1103515245 + 12345) >>> 0
    bytes[index] = index % 3 === 0 ? state >>> 24 : index % 251
  }
  return bytes
}

describe('local analysis zlib shim', () => {
  it('inflates raw deflate streams like node:zlib', () => {
    const input = sampleBytes(300_000)
    const compressed = nodeZlib.deflateRawSync(input)
    expect(inflateRawSync(compressed)).toEqual(new Uint8Array(nodeZlib.inflateRawSync(compressed)))
  })

  it('inflates zlib streams like node:zlib', () => {
    const input = sampleBytes(200_000, 3)
    const compressed = nodeZlib.deflateSync(input)
    const expected = new Uint8Array(nodeZlib.inflateSync(compressed, { finishFlush: nodeZlib.constants.Z_SYNC_FLUSH }))
    expect(inflateSync(compressed, { finishFlush: constants.Z_SYNC_FLUSH })).toEqual(expected)
    expect(expected).toEqual(input)
  })

  it('keeps a sync-flushed stream without a final block, as Civ saves write them', async () => {
    const input = sampleBytes(150_000, 11)
    const stream = nodeZlib.createDeflate()
    const chunks: Buffer[] = []
    stream.on('data', chunk => chunks.push(chunk))
    stream.write(input)
    await new Promise<void>(resolve => stream.flush(nodeZlib.constants.Z_SYNC_FLUSH, resolve))
    const flushed = Buffer.concat(chunks)
    expect([...flushed.subarray(-4)]).toEqual([0, 0, 0xff, 0xff])
    const expected = nodeZlib.inflateSync(flushed, { finishFlush: nodeZlib.constants.Z_SYNC_FLUSH })
    const actual = inflateSync(flushed, { finishFlush: constants.Z_SYNC_FLUSH })
    expect(actual).toEqual(new Uint8Array(expected))
    expect(actual).toEqual(input)
    expect(() => inflateSync(flushed)).toThrow()
    expect(() => nodeZlib.inflateSync(flushed)).toThrow()
    stream.destroy()
  })

  it('returns the decoded prefix of a truncated stream with Z_SYNC_FLUSH', () => {
    const input = sampleBytes(120_000, 5)
    const compressed = nodeZlib.deflateSync(input)
    const truncated = compressed.subarray(0, Math.floor(compressed.length / 2))
    const expected = new Uint8Array(nodeZlib.inflateSync(truncated, { finishFlush: nodeZlib.constants.Z_SYNC_FLUSH }))
    const actual = inflateSync(truncated, { finishFlush: constants.Z_SYNC_FLUSH })
    expect(actual.length).toBeGreaterThan(0)
    expect(actual).toEqual(input.subarray(0, actual.length))
    expect(Math.abs(actual.length - expected.length)).toBeLessThan(70_000)
    expect(() => inflateRawSync(truncated.subarray(2))).toThrow()
  })

  it('rejects output above maxOutputLength', () => {
    const compressed = nodeZlib.deflateRawSync(sampleBytes(10_000))
    expect(() => nodeZlib.inflateRawSync(compressed, { maxOutputLength: 1000 })).toThrow(RangeError)
    expect(() => inflateRawSync(compressed, { maxOutputLength: 1000 })).toThrow(RangeError)
    expect(inflateRawSync(compressed, { maxOutputLength: 10_000 }).length).toBe(10_000)
  })

  it('rejects a bad zlib header', () => {
    expect(() => inflateSync(new Uint8Array([1, 2, 3, 4]), { finishFlush: constants.Z_SYNC_FLUSH })).toThrow()
  })
})

describe('local analysis crypto shim', () => {
  const vectors = [
    ['', 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'],
    ['abc', 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'],
    [
      'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq',
      '248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1',
    ],
  ] as const

  it('matches known SHA-256 vectors', () => {
    for (const [input, digest] of vectors) expect(createHash('sha256').update(input).digest('hex')).toBe(digest)
  })

  it('matches node:crypto across block boundaries, chunked updates and unicode text', () => {
    for (const length of [0, 1, 55, 56, 63, 64, 65, 119, 120, 128, 1000, 100_003]) {
      const bytes = sampleBytes(length, length + 1)
      const expected = nodeCrypto.createHash('sha256').update(bytes).digest('hex')
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(expected)
      const chunked = createHash('sha256')
      for (let offset = 0; offset < length; offset += 37) chunked.update(bytes.subarray(offset, offset + 37))
      expect(chunked.digest('hex')).toBe(expected)
    }
    const text = 'Turn 1, Áron’s 🏛 deal\r\n'.repeat(50)
    expect(createHash('sha256').update(text).digest('hex')).toBe(
      nodeCrypto.createHash('sha256').update(text).digest('hex'),
    )
  })
})

describe('local analysis folder zip', () => {
  it('stores each file under its relative path', () => {
    const save = sampleBytes(5000)
    const log = new TextEncoder().encode('Game Turn, Player\r\n1, 0\r\n')
    const zip = zipFolderFiles([
      { path: 'Game test/AutoSave_0001.Civ6Save', bytes: save.slice().buffer },
      { path: 'Game test\\Logs\\Player_Stats.csv', bytes: log.slice().buffer },
    ])
    const entries = unzipSync(zip)
    expect(Object.keys(entries).sort()).toEqual(['Game test/AutoSave_0001.Civ6Save', 'Game test/Logs/Player_Stats.csv'])
    expect(entries['Game test/AutoSave_0001.Civ6Save']).toEqual(save)
    expect(entries['Game test/Logs/Player_Stats.csv']).toEqual(log)
  })

  it('joins paths with forward slashes', () => {
    expect(join('C:\\Users', 'Firaxis Games', 'Cache')).toBe('C:/Users/Firaxis Games/Cache')
  })
})
