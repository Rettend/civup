/**
 * Civ VI's DiplomacyDeals.log: a "Turn N, Enacting Deal id ..." line followed by one ", Enacting Deal
 * Item ..." line per item. Only enacted gold items are read.
 */
import type { CivupGoldTransfer } from './postgame-types.ts'
import { checkSize, mergeTurnRuns } from './turn-log.ts'

export interface CivupDealsLog {
  transfers: CivupGoldTransfer[]
  /** Deals of any kind, after reloads were applied. */
  deals: number
  skippedRows: number
  reloads: number
  supersededRows: number
}

const DEAL = /^Turn (\d{1,5}), (Enacting Deal id|Removing expired Deal Items from id) \d+ for player \d+ and \d+\s*$/
const ITEM =
  /^, Enacting Deal Item ID \d+, from player (\d{1,2}), to player (\d{1,2}), type ([^,]{1,96}), subType -?\d+ \([^)]*\), value type [^,]*, amount (-?\d{1,10}), duration (\d{1,5})\s*$/

export function parseDealsLog(
  texts: readonly string[],
  options: { restartTurns?: readonly number[] } = {},
): CivupDealsLog {
  let skippedRows = 0
  interface DealLine {
    turn: number
    deal: boolean
    transfer: CivupGoldTransfer | null
  }
  const versions = texts.map(text => {
    checkSize(text)
    const records: DealLine[] = []
    let turn: number | null = null
    let enacting = false
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      if (line.length > 512) {
        skippedRows++
        continue
      }
      const deal = DEAL.exec(line)
      if (deal) {
        turn = Number(deal[1])
        enacting = deal[2] === 'Enacting Deal id'
        if (turn > 10_000) turn = null
        else if (enacting) records.push({ turn, deal: true, transfer: null })
        continue
      }
      if (line.startsWith(', Removing expired Deal Item')) continue
      const item = ITEM.exec(line)
      if (!item || turn == null || !enacting) {
        skippedRows++
        continue
      }
      const [from, to, amount, duration] = [item[1], item[2], item[4], item[5]].map(Number) as [
        number,
        number,
        number,
        number,
      ]
      if (item[3] !== 'Gold') continue
      if (from > 63 || to > 63 || from === to || amount <= 0) {
        skippedRows++
        continue
      }
      records.push({ turn, deal: false, transfer: { turn, from, to, amount, duration } })
    }
    return records
  })
  const merged = mergeTurnRuns(versions, options.restartTurns)
  return {
    transfers: merged.records.flatMap(record => (record.transfer ? [record.transfer] : [])),
    deals: merged.records.filter(record => record.deal).length,
    skippedRows,
    reloads: merged.reloads,
    supersededRows: merged.supersededRows,
  }
}

/** Gold per turn a player was paying or being paid at the end of `turn`. Cancelled deals aren't logged. */
export function goldPerTurnAt(transfers: readonly CivupGoldTransfer[], player: number, turn: number) {
  let given = 0
  let received = 0
  for (const transfer of transfers) {
    if (transfer.duration <= 0 || transfer.turn > turn || turn >= transfer.turn + transfer.duration) continue
    if (transfer.from === player) given += transfer.amount
    if (transfer.to === player) received += transfer.amount
  }
  return { given, received }
}
