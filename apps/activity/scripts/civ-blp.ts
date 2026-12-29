/** Reads icon atlases out of a packed Civ VI UI texture file (Icons.blp) as uncompressed DDS. */
export function readBlpTexture(file: Uint8Array, name: string): Uint8Array | null {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength)
  const start = view.getUint32(8, true)
  const end = start + view.getUint32(12, true)
  const dataStart = view.getUint32(16, true)
  const hash = fnv1a(name)

  let payload: Uint8Array | null = null
  let layout: { width: number; height: number; words: number; block: number; refBytes: number } | null = null
  for (let at = start + 16; at + 44 <= end; at++) {
    if (view.getUint32(at, true) !== hash) continue
    const size = Number(view.getBigUint64(at - 8, true))
    if (size && view.getUint32(at + 16, true) * 4 === size) {
      const offset = dataStart + Number(view.getBigUint64(at - 16, true))
      payload = file.subarray(offset, offset + size)
    }
    const block = view.getUint16(at + 40, true)
    const refBytes = view.getUint16(at + 42, true)
    if ([2, 4, 8, 16].includes(block) && (refBytes === 1 || refBytes === 2))
      layout = {
        width: view.getUint16(at + 20, true),
        height: view.getUint16(at + 22, true),
        words: view.getUint32(at + 36, true),
        block,
        refBytes,
      }
  }
  if (!payload || !layout) return null

  // Unique square blocks of RGBA pixels, then one block number for each position in the image.
  const { width, height, words, block, refBytes } = layout
  const columns = Math.ceil(width / block)
  const rows = Math.ceil(height / block)
  if (words * 4 + columns * rows * refBytes > payload.length) return null
  const dds = new Uint8Array(128 + width * height * 4)
  const header = new DataView(dds.buffer)
  dds.set(new TextEncoder().encode('DDS '))
  header.setUint32(12, height, true)
  header.setUint32(16, width, true)
  header.setUint32(88, 32, true)
  header.setUint32(92, 0xff, true)
  for (let index = 0; index < columns * rows; index++) {
    const ref = words * 4 + index * refBytes
    const source = (refBytes === 1 ? payload[ref]! : payload[ref]! | (payload[ref + 1]! << 8)) * block * block * 4
    const x = (index % columns) * block
    const y = Math.floor(index / columns) * block
    const length = Math.min(block, width - x) * 4
    for (let row = 0; row < block && y + row < height; row++) {
      const from = source + row * block * 4
      dds.set(payload.subarray(from, from + length), 128 + ((y + row) * width + x) * 4)
    }
  }
  return dds
}

function fnv1a(text: string) {
  let hash = 0x811c9dc5
  for (const byte of new TextEncoder().encode(text)) hash = Math.imul(hash ^ byte, 0x01000193) >>> 0
  return hash
}
