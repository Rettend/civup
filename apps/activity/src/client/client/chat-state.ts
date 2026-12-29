import type { ChatClientMessage, ChatMessage, ChatServerMessage, QuickMessageKey } from '@civup/session'
import { createSignal } from 'solid-js'

type Write = Exclude<ChatClientMessage, { type: 'chat-read' }>
type History = Extract<ChatServerMessage, { type: 'chat-history' }>
export interface ChatServices {
  history: (before?: number, signal?: AbortSignal) => Promise<History>
  send: (message: Write) => boolean
  subscribe: (accept: (message: ChatServerMessage) => void) => () => void
}

/** A write is retained byte-for-byte until acknowledged; never resequence an ambiguous retry. */
export function createChatState(sessionId: string, services: ChatServices, playerId?: string) {
  const [messages, setMessages] = createSignal<ChatMessage[]>([])
  const [nextBefore, setNextBefore] = createSignal<number | null>(null)
  const [loading, setLoading] = createSignal(false)
  const [ready, setReady] = createSignal(false)
  const [pending, setPending] = createSignal(false)
  const [acknowledgedText, setAcknowledgedText] = createSignal<string | null>(null)
  const [blocked, setBlocked] = createSignal(false)
  const [error, setError] = createSignal<'history' | 'write' | 'changed' | 'rejected' | null>(null)
  let nextSequence: number | null = null
  let write: Write | null = null
  let disposed = false
  let readVersion = 0
  let readController: AbortController | null = null
  let timeout: ReturnType<typeof setTimeout> | undefined
  const deletedIds = new Set<number>()
  let prunedThrough = 0
  function rememberDeletion(id: number) {
    if (id <= prunedThrough) return
    deletedIds.add(id)
    if (deletedIds.size > 256) {
      prunedThrough = Math.min(...deletedIds)
      deletedIds.delete(prunedThrough)
    }
  }
  const merge = (items: ChatMessage[]) =>
    setMessages(previous => {
      const knownDeleted = new Set(previous.filter(item => item.deleted).map(item => item.id))
      for (const item of items) if (item.deleted) rememberDeletion(item.id)
      return [
        ...new Map(
          [
            ...previous,
            // Older unredacted rows cannot be trusted once their deletion records may have been pruned.
            ...items
              .filter(item => item.id > prunedThrough || item.deleted)
              .map(item =>
                item.deleted || knownDeleted.has(item.id) || deletedIds.has(item.id)
                  ? Object.assign({}, item, { deleted: true, text: null, quickKey: null })
                  : item,
              ),
          ].map(item => [item.id, item]),
        ).values(),
      ]
        .sort((a, b) => a.id - b.id)
        .slice(-80)
    })
  async function refresh(before?: number) {
    const version = ++readVersion
    readController?.abort()
    const controller = new AbortController()
    readController = controller
    setLoading(true)
    if (!before) {
      nextSequence = null
      setReady(false)
    }
    try {
      const history = await services.history(before, controller.signal)
      if (disposed || version !== readVersion || history.sessionId !== sessionId) return
      merge(history.messages)
      setNextBefore(history.nextBefore)
      // A history refresh may reveal another device's write. Only an ack can resolve our pending write.
      nextSequence = Math.max(nextSequence ?? 0, history.nextSequence)
      setReady(true)
      if (!write) setError(null)
    } catch (cause) {
      if (!disposed && version === readVersion && !controller.signal.aborted) {
        console.error('Chat history failed', cause)
        setError('history')
      }
    } finally {
      if (!disposed && version === readVersion) setLoading(false)
    }
  }
  function accept(message: ChatServerMessage) {
    if (disposed || ('sessionId' in message && message.sessionId !== sessionId)) return
    if (message.type === 'chat-message') {
      merge([message.message])
    } else if (message.type === 'chat-moderated') {
      if (message.targetId === playerId && message.action !== 'delete_message') setBlocked(message.action !== 'restore')
      if (message.action === 'delete_message') {
        if (message.messageId !== null) rememberDeletion(message.messageId)
        setMessages(previous =>
          previous.map(item =>
            item.id === message.messageId ? { ...item, deleted: true, text: null, quickKey: null } : item,
          ),
        )
      }
    } else if (message.type === 'chat-ack') {
      if (write?.sequence !== message.sequence) return
      if (write.type === 'chat-send' && 'text' in write) setAcknowledgedText(write.text ?? null)
      clearTimeout(timeout)
      write = null
      nextSequence = message.nextSequence
      setPending(false)
      setReady(true)
      setError(null)
    } else if (message.type === 'chat-error') {
      console.error('Chat write rejected', message.message)
      clearTimeout(timeout)
      write = null
      setPending(false)
      const stale =
        message.message === 'Chat changed on another device. Reload chat before sending this message.' ||
        message.message === 'Reload chat before sending another message.'
      const rejected = stale ? 'changed' : 'rejected'
      if (
        [
          'This match was cancelled. Chat is read-only.',
          'You cannot send messages in this match chat.',
          'You were removed from this match chat.',
          'This match is closed.',
          'This match is private.',
        ].includes(message.message)
      )
        setBlocked(true)
      setError(rejected)
      // A rejected sequence is never automatically replayed as a new message.
      void refresh().then(() => {
        if (!disposed) setError(rejected)
      })
    }
  }
  const unsubscribe = services.subscribe(accept)
  function transmit() {
    if (!write || disposed) return false
    clearTimeout(timeout)
    const attempt = write
    setPending(true)
    let sent = false
    try {
      sent = services.send(attempt)
    } catch (cause) {
      console.error('Chat send interrupted', cause)
    }
    if (write !== attempt) return sent
    if (!sent) {
      setError('write')
    } else {
      setError(null)
      timeout = setTimeout(() => {
        if (!disposed && write) setError('write')
      }, 8_000)
    }
    return sent
  }
  function send(input: { text: string } | { quickKey: QuickMessageKey }) {
    if (write || nextSequence === null || disposed) return false
    if (
      'text' in input &&
      (!input.text.trim() ||
        new TextEncoder().encode(input.text.trim()).length > 512 ||
        [...input.text].some(character => character.charCodeAt(0) < 32 && character !== '\t' && character !== '\n'))
    )
      return false
    write = Object.freeze({ type: 'chat-send', sequence: nextSequence, ...input })
    return transmit()
  }
  function moderate(input: Omit<Extract<Write, { type: 'chat-moderate' }>, 'type' | 'sequence'>) {
    if (
      write ||
      nextSequence === null ||
      disposed ||
      !input.reason.trim() ||
      new TextEncoder().encode(input.reason).length > 200
    )
      return false
    write = Object.freeze({ type: 'chat-moderate', sequence: nextSequence, ...input })
    return transmit()
  }
  return {
    messages,
    nextBefore,
    loading,
    ready,
    pending,
    acknowledgedText,
    blocked,
    error,
    refresh,
    send,
    moderate,
    retry: transmit,
    disconnected: () => {
      nextSequence = null
      setReady(false)
      if (write) {
        clearTimeout(timeout)
        setError('write')
      }
    },
    dispose: () => {
      disposed = true
      readVersion++
      clearTimeout(timeout)
      readController?.abort()
      unsubscribe()
      write = null
    },
  }
}
