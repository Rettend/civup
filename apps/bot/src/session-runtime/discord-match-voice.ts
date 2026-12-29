import type { MatchVoiceEvent } from '../services/match-voice/coordinator.ts'
import type { MatchVoiceInput, MatchVoiceSyncResult } from '../services/match-voice/index.ts'
import type { SessionRecord } from './session-record.ts'
import { canStartWithPlayerCount } from '@civup/game'
import { MatchVoiceCoordinatorError, sendMatchVoiceEvent } from '../services/match-voice/client.ts'
import { matchVoicePlayers } from '../services/match-voice/index.ts'
import { buildSessionRosterSlotEntries } from './session-record.ts'

const TRACKED_KEY = 'discord-match-voice:tracked'
const SEQ_KEY = 'discord-match-voice:seq'
const OUTBOX_KEY = 'discord-match-voice:outbox'
const MAX_OUTBOX = 100
const RESEND_MS = 20_000
const MAX_RESEND_MS = 10 * 60_000
const MAX_ATTEMPTS = 10

export interface DiscordMatchVoiceEnv {
  ALLOWED_DISCORD_GUILD_ID?: string
  MatchVoiceCoordinator?: DurableObjectNamespace
  MATCH_VOICE_LOCATION_HINT?: string
}

/** Builds the match voice input for a session record. */
export function discordMatchVoiceInput(
  record: SessionRecord,
  allowedGuildId: string | null,
  appVoice: boolean,
): MatchVoiceInput {
  // App lobbies have no server of their own, and no channel either when the post failed.
  const madeInApp = record.creationRequest !== undefined
  const guildId = record.guildId ?? (record.projectionState.channelId || madeInApp ? allowedGuildId : null)
  const live = record.phase === 'draft' || record.phase === 'swap' || record.phase === 'active'
  const { channelId, messageId } = record.projectionState
  const frozenAt = 'frozenAt' in record ? record.frozenAt : null
  const prepare =
    record.phase === 'open' &&
    !appVoice &&
    record.config.matchVoice === true &&
    canStartWithPlayerCount(record.mode, buildSessionRosterSlotEntries(record).length, record.roster.slots.length, {
      redDeath: record.config.redDeath,
      permanentAlly: record.config.permanentAlly,
    })
  return {
    sessionId: record.id,
    guildId,
    matchId: record.matchId,
    mode: record.mode,
    phase: record.phase,
    endedAt: 'closedAt' in record ? record.closedAt : null,
    epoch: live ? `${record.matchId}:${frozenAt}` : null,
    players: matchVoicePlayers(record.mode, record.roster.slots),
    message: channelId && messageId ? { channelId, messageId } : null,
    appVoice,
    matchVoice: record.config.matchVoice === true,
    ...(prepare ? { prepare: true } : {}),
  }
}

/** Sends a match voice event to the coordinator of the given Discord server. */
export type MatchVoiceSender = (
  guildId: string,
  event: Extract<MatchVoiceEvent, { type: 'sync' }>,
) => Promise<MatchVoiceSyncResult>

interface OutgoingEvent {
  guildId: string
  seq: number
  input: MatchVoiceInput
  /** Failed sends so far. */
  attempts?: number
}

interface Outbox {
  events: OutgoingEvent[]
  /** When to send again after the coordinator could not be reached. */
  retryAt: number | null
}

/**
 * Tells the server's match voice coordinator about changes to the session record. The coordinator does all of the
 * Discord work. Each event is saved before it is sent and stays saved until the coordinator has handled it, and
 * events are sent strictly in order, so a draft that could not be delivered is never skipped by a later event.
 * An event is dropped when the coordinator refuses it or after ten failed sends, and once the session has ended
 * only its final event is tried. The coordinator's own upkeep cleans up after any event it never received.
 */
export class DiscordMatchVoiceRunner {
  private chain: Promise<void> = Promise.resolve()
  private lastKey: string | null = null

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly env: DiscordMatchVoiceEnv,
    private readonly background: (task: Promise<unknown>) => void,
    private readonly reschedule: () => Promise<void>,
    private readonly sender?: MatchVoiceSender,
  ) {}

  observe(record: SessionRecord, appVoice: boolean): void {
    const send = this.send()
    if (!send) return
    const input = discordMatchVoiceInput(record, this.env.ALLOWED_DISCORD_GUILD_ID ?? null, appVoice)
    const guildId = input.guildId
    if (!guildId) return
    const key = JSON.stringify(input)
    if (key === this.lastKey) return
    this.lastKey = key
    this.enqueue(async () => {
      if (input.phase === 'draft' || input.prepare) await this.storage.put(TRACKED_KEY, true)
      else if (!(await this.storage.get<boolean>(TRACKED_KEY))) return
      // Starts from the clock, so the order still holds if this session's storage was ever cleared.
      const seq = Math.max(((await this.storage.get<number>(SEQ_KEY)) ?? 0) + 1, Date.now())
      const outbox = await this.readOutbox()
      outbox.events.push({ guildId, seq, input })
      if (outbox.events.length > MAX_OUTBOX) {
        console.error('[match-voice] too many unsent match voice updates; dropping the oldest', {
          sessionId: input.sessionId,
        })
        outbox.events.splice(0, outbox.events.length - MAX_OUTBOX)
      }
      await this.storage.put(SEQ_KEY, seq)
      await this.storage.put(OUTBOX_KEY, outbox)
      await this.flush(send)
    })
  }

  async nextAlarm(): Promise<number | null> {
    const outbox = await this.readOutbox()
    return outbox.events.length ? (outbox.retryAt ?? Date.now()) : null
  }

  /** Sends saved events again that could not be delivered earlier. Call outside the session's command queue. */
  async runDue(_sessionId: string, now = Date.now()): Promise<void> {
    const send = this.send()
    if (!send) return
    this.enqueue(async () => {
      const outbox = await this.readOutbox()
      if (outbox.events.length && (outbox.retryAt ?? 0) <= now) await this.flush(send)
    })
    await this.chain
  }

  settled(): Promise<void> {
    return this.chain
  }

  private async readOutbox(): Promise<Outbox> {
    return (await this.storage.get<Outbox>(OUTBOX_KEY)) ?? { events: [], retryAt: null }
  }

  /** Sends saved events oldest first, each until the coordinator has handled it. Stops at the first failure. */
  private async flush(send: MatchVoiceSender) {
    const outbox = await this.readOutbox()
    while (outbox.events.length) {
      const next = outbox.events[0]!
      try {
        const result = await send(next.guildId, { type: 'sync', seq: next.seq, input: next.input })
        outbox.events.shift()
        outbox.retryAt = null
        await this.storage.put(OUTBOX_KEY, outbox)
        if (result.tracked) await this.storage.put(TRACKED_KEY, true)
        else await this.storage.delete(TRACKED_KEY)
      } catch (error) {
        const attempts = (next.attempts ?? 0) + 1
        const status = error instanceof MatchVoiceCoordinatorError ? error.status : null
        const refused = status != null && status >= 400 && status < 500
        const last = outbox.events[outbox.events.length - 1]!
        const ended = last.input.phase === 'reported' || last.input.phase === 'cancelled'
        if (refused || attempts >= MAX_ATTEMPTS || ended) {
          // A session that has ended only needs its final event; it is tried once before the outbox is cleared.
          const dropped = ended ? (next === last ? outbox.events.length : outbox.events.length - 1) : 1
          console.error(
            '[match-voice] dropped match voice updates the coordinator did not take',
            { sessionId: next.input.sessionId, phase: next.input.phase, attempts, status, dropped },
            error,
          )
          outbox.events.splice(0, dropped)
          outbox.retryAt = null
          await this.storage.put(OUTBOX_KEY, outbox)
          continue
        }
        console.error(
          '[match-voice] could not reach the match voice coordinator',
          { sessionId: next.input.sessionId, attempts },
          error,
        )
        next.attempts = attempts
        outbox.retryAt = Date.now() + Math.min(RESEND_MS * 2 ** (attempts - 1), MAX_RESEND_MS)
        await this.storage.put(OUTBOX_KEY, outbox)
        break
      }
    }
    await this.reschedule()
  }

  private enqueue(task: () => Promise<void>) {
    this.chain = this.chain.then(task).catch(error => {
      this.lastKey = null
      console.error('[match-voice] could not update match voice channels', error)
    })
    this.background(this.chain)
  }

  private send(): MatchVoiceSender | null {
    if (this.sender) return this.sender
    const namespace = this.env.MatchVoiceCoordinator
    const hint = this.env.MATCH_VOICE_LOCATION_HINT
    return namespace ? (guildId, event) => sendMatchVoiceEvent(namespace, guildId, event, hint) : null
  }
}
