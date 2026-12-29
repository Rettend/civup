import { listAutosaveZipEntries } from '@civup/civ6-save-metadata'
import { parseCivReplaySavePackets } from './civreplay/packet.ts'
import { readSaveEntry, recordingEntries } from './save-source.ts'

export function localStartsAllowed(running: boolean, newest: number | null | undefined, now = Date.now()) {
  return running === false || (running === true && newest != null && newest > 0 && now - newest > 86_400_000)
}

function zipTime(bytes: Uint8Array, offset: number): number | null {
  const header = new DataView(bytes.buffer, bytes.byteOffset + offset, bytes.length - offset)
  const extra = 30 + header.getUint16(26, true)
  const end = extra + header.getUint16(28, true)
  for (let pos = extra; pos + 4 <= end;) {
    const type = header.getUint16(pos, true)
    const length = header.getUint16(pos + 2, true)
    pos += 4
    if (pos + length > end) return null
    if (type === 0x5455 && length >= 5 && header.getUint8(pos) & 1) return header.getUint32(pos + 1, true) * 1000
    pos += length
  }
  const time = header.getUint16(10, true)
  const date = header.getUint16(12, true)
  const year = 1980 + (date >> 9)
  const month = (date >> 5) & 15
  const day = date & 31
  const hour = time >> 11
  const minute = (time >> 5) & 63
  const second = (time & 31) * 2
  const stamp = new Date(year, month - 1, day, hour, minute, second)
  if (
    stamp.getFullYear() !== year ||
    stamp.getMonth() + 1 !== month ||
    stamp.getDate() !== day ||
    stamp.getHours() !== hour ||
    stamp.getMinutes() !== minute ||
    stamp.getSeconds() !== second
  )
    return null
  return stamp.getTime()
}

export function newestSaveTime(
  name: string,
  bytes: Uint8Array,
  names: ReadonlySet<string> | undefined,
  timestamps: readonly (string | null)[],
  modifiedAt?: number,
) {
  const times = timestamps.map(t => (t == null ? modifiedAt : Number(t) * 1000))
  if (!/\.(Civ6Save|json)$/i.test(name)) {
    const entries = recordingEntries(bytes, names)
    if (entries.length !== timestamps.length || timestamps.includes(null)) {
      const selected = listAutosaveZipEntries(bytes, entries)
      if (selected.length !== timestamps.length) return null
      const indexes = new Map(selected.map((e, i) => [e.localHeaderOffset, i]))
      for (const entry of entries) {
        const index = indexes.get(entry.localHeaderOffset)
        if (index != null) {
          if (timestamps[index] == null) times[index] = zipTime(bytes, entry.localHeaderOffset) ?? undefined
          continue
        }
        // The report keeps one save per turn. An earlier copy can still be the newest by time.
        try {
          const { timestamp } = parseCivReplaySavePackets(readSaveEntry(bytes, entry))
          times.push(
            timestamp == null ? (zipTime(bytes, entry.localHeaderOffset) ?? undefined) : Number(timestamp) * 1000,
          )
        } catch {
          return null
        }
      }
    }
  }
  let latest = 0
  for (const time of times) {
    if (time == null || !Number.isSafeInteger(time) || time < Date.UTC(2016, 0)) return null
    latest = Math.max(latest, time)
  }
  return latest || null
}
