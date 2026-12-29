import type { ChatClientMessage, ChatMessage, ChatModeration, ChatServerMessage, SocialPlayer } from '@civup/session'
import { quickMessageKeys } from '@civup/session'
import { SocialError } from '../services/social/common.ts'
import { canModerateMatchCommunication } from './communication-access.ts'

export interface ChatContext {
  sessionId: string
  hostId: string
  participants: readonly string[]
  cancelled: boolean
}
interface Writer {
  sequence: number
  fingerprint: string
  window: number
  count: number
}
interface ChatState {
  nextId: number
  messages: ChatMessage[]
  audit: ChatModeration[]
  restrictions: Record<string, 'restricted' | 'removed'>
  writers: Record<string, Writer>
  roomWindow?: number
  roomCount?: number
}
const storageKey = 'match-chat:v1'
function removedIds(state: ChatState) {
  return new Set(
    Object.entries(state.restrictions)
      .filter(([, restriction]) => restriction === 'removed')
      .map(([id]) => id),
  )
}

/** The owner runs commands in its existing serialized operation queue. No draft state enters chat. */
export class MatchChat {
  constructor(private storage: Pick<DurableObjectStorage, 'get' | 'put'>) {}
  private async load(): Promise<ChatState> {
    return structuredClone(
      (await this.storage.get<ChatState>(storageKey)) ?? {
        nextId: 1,
        messages: [],
        audit: [],
        restrictions: {},
        writers: {},
      },
    )
  }
  private async save(state: ChatState) {
    state.messages = state.messages.slice(-80)
    state.audit = state.audit.slice(-100)
    while (
      new TextEncoder().encode(JSON.stringify(state)).length > 100000 &&
      (state.messages.length > 10 || state.audit.length > 10)
    ) {
      if (state.messages.length > 10) state.messages.shift()
      if (state.audit.length > 10) state.audit.shift()
    }
    if (new TextEncoder().encode(JSON.stringify(state)).length > 100000)
      throw new SocialError('This match chat is full.', 409)
    await this.storage.put(storageKey, state)
  }
  async isRemoved(id: string) {
    return (await this.load()).restrictions[id] === 'removed'
  }
  async removedPlayerIds() {
    return removedIds(await this.load())
  }
  async removeFromVoice(context: ChatContext, actor: string, target: string, reason: string, moderator: boolean) {
    const state = await this.load()
    this.admit(actor, moderator, state)
    if (!canModerateMatchCommunication(context, actor, target, moderator))
      throw new SocialError('You can only moderate spectators in this match.', 403)
    if (state.restrictions[target] === 'removed') return null
    if (!state.restrictions[target] && Object.keys(state.restrictions).length >= 256)
      throw new SocialError('Too many players have been restricted in this match.', 409)
    state.restrictions[target] = 'removed'
    state.audit.push({
      id: state.nextId++,
      actorId: actor,
      targetId: target,
      action: 'remove',
      messageId: null,
      reason,
      createdAt: Date.now(),
    })
    await this.save(state)
    return {
      type: 'chat-moderated',
      sessionId: context.sessionId,
      action: 'remove',
      targetId: target,
      messageId: null,
    } as const
  }
  private admit(id: string, moderator: boolean, state: ChatState) {
    if (state.restrictions[id] === 'removed' && !moderator)
      throw new SocialError('You were removed from this match chat.', 403)
  }
  async read(
    context: ChatContext,
    id: string,
    moderator: boolean,
    before?: number,
    limit = 40,
    hidden: ReadonlySet<string> | ((authors: readonly string[]) => Promise<ReadonlySet<string>>) = new Set(),
  ): Promise<ChatServerMessage> {
    if (
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50 ||
      (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
    )
      throw new SocialError('Choose a valid chat page.')
    const state = await this.load()
    this.admit(id, moderator, state)
    const rows = state.messages.filter(message => before === undefined || message.id < before).toReversed()
    const page = rows.slice(0, limit)
    const hiddenIds =
      typeof hidden === 'function' ? await hidden([...new Set(page.map(message => message.player.playerId))]) : hidden
    return {
      type: 'chat-history',
      sessionId: context.sessionId,
      messages: page.filter(message => !hiddenIds.has(message.player.playerId)),
      nextBefore: rows.length > limit ? page.at(-1)!.id : null,
      nextSequence: (state.writers[id]?.sequence ?? 0) + 1,
    }
  }
  async audit(context: ChatContext, id: string, moderator: boolean, before?: number) {
    if (before !== undefined && (!Number.isSafeInteger(before) || before < 1))
      throw new SocialError('Choose a valid chat page.')
    if (id !== context.hostId && !moderator)
      throw new SocialError('Only the host or an app moderator can read chat moderation history.', 403)
    const state = await this.load()
    return state.audit
      .filter(entry => before === undefined || entry.id < before)
      .slice(-50)
      .toReversed()
  }
  async apply(
    context: ChatContext,
    player: SocialPlayer,
    moderator: boolean,
    input: unknown,
    now = Date.now(),
  ): Promise<{ ack: ChatServerMessage; event: ChatServerMessage | null; removedPlayerIds: ReadonlySet<string> }> {
    if (!input || typeof input !== 'object' || Array.isArray(input) || JSON.stringify(input).length > 4096)
      throw new SocialError('Send a shorter chat request.')
    const command = input as Exclude<ChatClientMessage, { type: 'chat-read' }>
    if (
      !['chat-send', 'chat-moderate'].includes(command.type) ||
      !Number.isSafeInteger(command.sequence) ||
      command.sequence < 1
    )
      throw new SocialError('Reload chat before sending another message.', 409)
    const id = player.playerId,
      state = await this.load()
    this.admit(id, moderator, state)
    const canonical =
      command.type === 'chat-send'
        ? {
            type: command.type,
            sequence: command.sequence,
            text: typeof command.text === 'string' ? command.text.trim() : null,
            quickKey: command.quickKey ?? null,
          }
        : {
            type: command.type,
            sequence: command.sequence,
            action: command.action,
            targetId: command.targetId,
            messageId: command.messageId ?? null,
            reason: typeof command.reason === 'string' ? command.reason.trim() : null,
          }
    const fingerprint = Array.from(
      new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(canonical)))),
    )
      .map(byte => byte.toString(16).padStart(2, '0'))
      .join('')
    const prior = state.writers[id]
    const ack = (alreadyApplied: boolean): ChatServerMessage => ({
      type: 'chat-ack',
      sessionId: context.sessionId,
      sequence: command.sequence,
      nextSequence: command.sequence + 1,
      alreadyApplied,
    })
    if (prior && command.sequence === prior.sequence && fingerprint === prior.fingerprint)
      return { ack: ack(true), event: null, removedPlayerIds: removedIds(state) }
    if (command.sequence !== (prior?.sequence ?? 0) + 1)
      throw new SocialError('Chat changed on another device. Reload chat before sending this message.', 409)
    const writers = Object.keys(state.writers).length
    if (
      !prior &&
      (writers >= 288 || (writers >= 256 && !moderator && context.hostId !== id && !context.participants.includes(id)))
    )
      throw new SocialError('This match chat is full.', 409)
    const window = prior && now - prior.window < 10000 ? prior.window : now
    const count = window === prior?.window ? prior.count + 1 : 1
    if (count > 6) throw new SocialError('Wait a moment before sending another chat message.', 429)
    let event: ChatServerMessage
    if (command.type === 'chat-send') {
      if (context.cancelled) throw new SocialError('This match was cancelled. Chat is read-only.', 403)
      if (state.restrictions[id] === 'restricted')
        throw new SocialError('You cannot send messages in this match chat.', 403)
      if (state.roomWindow === undefined || now - state.roomWindow >= 10000) {
        state.roomWindow = now
        state.roomCount = 0
      }
      if ((state.roomCount ?? 0) >= 30)
        throw new SocialError('Chat is busy. Wait a moment before sending another message.', 429)
      const text = typeof command.text === 'string' ? command.text.trim() : null
      const quick = command.quickKey ?? null
      if (
        (command.text !== undefined && typeof command.text !== 'string') ||
        (command.quickKey !== undefined && !quickMessageKeys.includes(command.quickKey)) ||
        Boolean(text) === Boolean(quick) ||
        (text &&
          (new TextEncoder().encode(text).length > 512 ||
            Array.from(text).some(character => character < ' ' && character !== '\t' && character !== '\n')))
      )
        throw new SocialError('Write a shorter message or choose one quick message.')
      const message: ChatMessage = {
        id: state.nextId++,
        player: {
          ...player,
          displayName: player.displayName.slice(0, 80),
          username: player.username?.slice(0, 32) ?? null,
        },
        createdAt: now,
        text,
        quickKey: quick,
        deleted: false,
      }
      state.messages.push(message)
      state.roomCount = (state.roomCount ?? 0) + 1
      event = { type: 'chat-message', sessionId: context.sessionId, message }
    } else {
      if (
        !['delete_message', 'restrict', 'remove', 'restore'].includes(command.action) ||
        typeof command.targetId !== 'string' ||
        !/^\d{1,20}$/.test(command.targetId) ||
        typeof command.reason !== 'string' ||
        !command.reason.trim() ||
        new TextEncoder().encode(command.reason).length > 200
      )
        throw new SocialError('Choose a player, an action, and a short reason.')
      if (!canModerateMatchCommunication(context, id, command.targetId, moderator))
        throw new SocialError('You can only moderate spectators in this match.', 403)
      let messageId: number | null = null
      if (command.action === 'delete_message') {
        const message = state.messages.find(
          entry => entry.id === command.messageId && entry.player.playerId === command.targetId,
        )
        if (!message) throw new SocialError('Chat message not found.', 404)
        messageId = message.id
        message.text = null
        message.quickKey = null
        message.deleted = true
      } else if (command.action === 'restore') {
        delete state.restrictions[command.targetId]
      } else {
        if (!state.restrictions[command.targetId] && Object.keys(state.restrictions).length >= 256)
          throw new SocialError('Too many players have been restricted in this match.', 409)
        state.restrictions[command.targetId] = command.action === 'remove' ? 'removed' : 'restricted'
      }
      state.audit.push({
        id: state.nextId++,
        actorId: id,
        targetId: command.targetId,
        action: command.action,
        messageId,
        reason: command.reason.trim(),
        createdAt: now,
      })
      event = {
        type: 'chat-moderated',
        sessionId: context.sessionId,
        action: command.action,
        targetId: command.targetId,
        messageId,
      }
    }
    state.writers[id] = { sequence: command.sequence, fingerprint, window, count }
    await this.save(state)
    return { ack: ack(false), event, removedPlayerIds: removedIds(state) }
  }
}
