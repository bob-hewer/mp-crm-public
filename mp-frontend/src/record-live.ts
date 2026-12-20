import { hashKey } from '@tanstack/react-query'
import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { applyPage, pageDelta, type RecordPage } from './record-page'

export type LiveQuery = {
  fields: readonly string[]
  relatedFields?: readonly string[]
  includeAvatar?: boolean
  includeCover?: boolean
  sort?: readonly { field: string; desc?: boolean }[]
  search?: string
  filter?: object
  filterText?: string
  includeTotal?: boolean
  watchContinuation?: true
  limit?: number
} & ({ offset?: number; cursor?: never } | { cursor?: string; offset?: never })

type Identity = { object: string; id?: string; csrfToken: string }
type Reset = 'revoked' | 'resync' | 'invalid'
export type LiveRecordsOptions = Identity & { query: LiveQuery; onReset?: (reason: Reset) => void }
const peer = z.object({ userId: z.guid(), field: z.string().optional() })
export type LiveDiscussion = {
  peers: z.infer<typeof peer>[]
  comments: number
  personal: number
  report: (field: string) => void
}
// Compare only versions of authorized rows already loaded for a visible
// related table. The socket itself reports just the affected field names.
export type MemberVersions = ReadonlyMap<string, { before?: number; after: number }>
export type LiveRecords = RecordPage & {
  status: 'idle' | 'connecting' | 'ready' | 'reconnecting' | Reset
  // Keep the accepted selection and rows together until the next window is complete.
  query?: LiveQuery
  cursor?: number
  selection?: number
  discussion?: LiveDiscussion
  relationCursors?: ReadonlyMap<string, number>
}

type Selection = { key: string; query: LiveQuery }
type Snapshot = Selection & RecordPage & Pick<LiveRecords, 'discussion' | 'relationCursors'> & { selection: number; cursor: number }
type Listener = (data: LiveRecords) => void

const frame = z.union([
  z.object({ type: z.enum(['revoked', 'resync', 'unavailable']) }),
  z.object({
    type: z.enum(['ready', 'update']),
    cursor: z.int().nonnegative(),
    selection: z.int().positive(),
    page: pageDelta.optional(),
    relations: z.string().array().optional(),
    presence: peer.array().optional(), comments: z.boolean().optional(), personal: z.boolean().optional(),
  }),
])

const streams = new Set<LiveStream>()
const connecting: LiveRecords = { status: 'connecting', rows: [] }
const idle: LiveRecords = { status: 'idle', rows: [] }

class LiveStream {
  listeners = new Set<Listener>()
  visible = connecting
  private socket?: WebSocket
  private timer?: ReturnType<typeof setTimeout>
  private retries = 0
  private server?: Snapshot
  private sent?: Selection

  constructor(readonly identity: Identity, public desired: Selection) {}

  matches({ object, id, csrfToken }: Identity) {
    return this.identity.object === object && this.identity.id === id && this.identity.csrfToken === csrfToken
  }

  private publish(data: LiveRecords) {
    this.visible = data
    for (const listener of this.listeners) listener(data)
  }

  private close() {
    clearTimeout(this.timer)
    const socket = this.socket
    this.socket = undefined
    socket?.close()
    this.sent = this.server = undefined
  }

  dispose() {
    streams.delete(this)
    this.close()
    this.visible = idle
  }

  private reset(reason: Reset) {
    this.dispose()
    this.publish({ status: reason, rows: [] })
  }

  private reconnect() {
    this.close()
    // Keep only the scroll extent, never the disconnected projection.
    // A terminal reset still drops the whole selection including the count.
    this.publish({ status: 'reconnecting', rows: [], total: this.visible.total })
    const delay = Math.min(30000, 500 * 2 ** this.retries++)
    this.timer = setTimeout(() => this.connect(), delay)
  }

  connect() {
    const url = new URL('/api/web/live', window.location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    let socket: WebSocket
    try {
      socket = new WebSocket(url)
    } catch {
      this.reset('invalid')
      return
    }
    this.socket = socket
    this.timer = setTimeout(() => this.reconnect(), 15000)
    socket.onopen = () => {
      if (this.socket === socket) this.send()
    }
    socket.onmessage = event => {
      if (this.socket !== socket) return
      try {
        this.receive(frame.parse(JSON.parse(event.data)))
      } catch {
        this.reset('invalid')
      }
    }
    socket.onclose = event => {
      if (this.socket !== socket) return
      if (event.code === 1008 || event.code === 1009) this.reset('invalid')
      else this.reconnect()
    }
  }

  private show(snapshot: Snapshot) {
    const { key: _, ...data } = snapshot
    this.publish({ status: 'ready', ...data })
  }

  select(next: Selection) {
    this.desired = next
    // A scroll can return to A while B is pending. A may have received
    // updates while hidden, so resume from the server snapshot right away.
    if (this.server?.key === next.key) this.show(this.server)
    else if (this.server && !this.sent) this.send()
  }

  private send() {
    const { query } = this.desired
    this.sent = this.desired
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.reconnect(), 15000)
    // Only the first frame carries credentials. A new socket always starts with a snapshot.
    this.socket!.send(JSON.stringify(this.server ? { query } : { ...this.identity, query }))
  }

  private receive(message: z.infer<typeof frame>) {
    if (!('selection' in message)) {
      if (message.type === 'unavailable') this.reconnect()
      else this.reset(message.type)
      return
    }

    const { type, selection, cursor, page } = message
    const previous = this.server
    if (previous && selection < previous.selection) return
    if (type !== (previous ? 'update' : 'ready') || cursor < (previous?.cursor ?? 0)) {
      throw new Error('Invalid live sequence')
    }
    const changed = selection !== previous?.selection
    if (changed) {
      if (!this.sent || selection !== (previous?.selection ?? 0) + 1 || !page) {
        throw new Error('Missing live selection acknowledgement')
      }
      clearTimeout(this.timer)
      this.retries = 0
    }
    // The saved card carries the complete presence set and independent
    // invalidations. Keep the last accepted page on a discussion-only frame.
    if (!page && !this.identity.id) return

    const accepted = changed ? this.sent : previous
    if (!accepted) throw new Error('Unsolicited live selection')
    const { key, query } = accepted
    const data = page ? applyPage(previous, page, this.identity.id) : previous
    if (!data) throw new Error('Missing initial card page')
    this.server = { ...data, key, query, selection, cursor }
    if (this.identity.id) {
      // React may batch several frames. Keep the latest journal position for
      // each affected field even when a later frame contains only presence.
      if (message.relations?.length) {
        const cursors = new Map(previous?.relationCursors)
        for (const field of message.relations) cursors.set(field, cursor)
        this.server.relationCursors = cursors
      } else {
        this.server.relationCursors = previous?.relationCursors
      }
      const last = previous?.discussion
      const socket = this.socket
      this.server.discussion = {
        peers: message.presence ?? last?.peers ?? [],
        comments: (last?.comments ?? 0) + Number(!!message.comments),
        personal: (last?.personal ?? 0) + Number(!!message.personal),
        report: last?.report ?? (field => {
          if (socket !== this.socket || !this.server || field && !this.server.query.fields.includes(field)) return
          socket?.send(JSON.stringify({ field }))
        }),
      }
    }
    if (changed) this.sent = undefined

    // A superseded response is still the base for the next delta. Apply it
    // privately and send only the most recent request after acknowledgement.
    if (key === this.desired.key) this.show(this.server)
    else if (!this.sent) this.send()
  }
}

// Share identical views until one of their consumers changes its query.
// Never reuse another session's socket, even for the same object and card.
export function useLiveRecords(options: LiveRecordsOptions | null): LiveRecords {
  const { object, id, csrfToken, query } = options ?? {}
  const identity = useMemo(() => object && csrfToken ? { object, id: id?.toLowerCase(), csrfToken } : null,
    [object, id, csrfToken])
  const key = hashKey([query])
  const current = useRef<LiveStream | null>(null)
  const [result, setResult] = useState<{ identity: Identity; data: LiveRecords }>()
  const onReset = useEffectEvent((reason: Reset) => options?.onReset?.(reason))
  const selection = useEffectEvent(() => ({ key, query: options!.query }))

  useLayoutEffect(() => {
    if (!identity) {
      current.current = null
      setResult(undefined)
      return
    }
    const previous = current.current
    let stream = [...streams].find(item => item.matches(identity) && item.desired.key === key)
    if (!stream && previous && streams.has(previous) && !previous.listeners.size && previous.matches(identity)) {
      stream = previous
      stream.select(selection())
    }
    const listener = (data: LiveRecords) => {
      setResult(old => old?.identity === identity && old.data === data ? old : { identity, data })
      if (data.status === 'revoked' || data.status === 'resync' || data.status === 'invalid') onReset(data.status)
    }
    if (!stream) {
      stream = new LiveStream(identity, selection())
      streams.add(stream)
      stream.listeners.add(listener)
      stream.connect()
    } else {
      stream.listeners.add(listener)
      // A new reader must never see an earlier selection from a shared stream.
      if (!stream.visible.query || hashKey([stream.visible.query]) === key) listener(stream.visible)
      else if (stream !== previous) listener(connecting)
    }
    current.current = stream
    return () => {
      stream.listeners.delete(listener)
      // Allow a query change or StrictMode remount to reclaim the connection.
      queueMicrotask(() => { if (!stream.listeners.size) stream.dispose() })
    }
  }, [identity, key])

  if (!identity) return idle
  return result?.identity === identity ? result.data : connecting
}
