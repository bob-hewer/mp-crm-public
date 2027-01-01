import { hashKey } from '@tanstack/react-query'
import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import { subscribeLive, type LiveChannel } from './live-socket'
import { observeRecordWrites } from './record-writes'
import { RecordRequestError, request } from './records'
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
  error?: unknown
  retry?: () => void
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
  private socket?: LiveChannel
  private fallback?: AbortController
  private snapshotTimer?: ReturnType<typeof setTimeout>
  private snapshotRetries = 0
  private savedVersion = 0
  private stopWatching: () => void
  private timer?: ReturnType<typeof setTimeout>
  private retries = 0
  private server?: Snapshot
  private sent?: Selection

  constructor(readonly identity: Identity, public desired: Selection) {
    this.stopWatching = observeRecordWrites(write => {
      if (write.object !== identity.object || identity.id && write.id !== identity.id) return
      void write.confirmed.then(saved => {
        if (!saved || !this.fallback) return
        if (identity.id) this.savedVersion = Math.max(this.savedVersion, saved.version)
        void this.snapshot()
      })
    })
  }

  matches({ object, id, csrfToken }: Identity) {
    return this.identity.object === object && this.identity.id === id && this.identity.csrfToken === csrfToken
  }

  refresh() {
    if (this.fallback) void this.snapshot()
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
    this.stopWatching()
    this.stopFallback()
    this.close()
    this.visible = idle
  }

  private reset(reason: Reset, error?: unknown) {
    this.dispose()
    this.publish({ status: reason, rows: [], error })
  }

  private reconnect() {
    this.close()
    // Drop the disconnected projection once. A confirmed HTTP page remains
    // usable throughout subsequent attempts to restore live delivery.
    if (!this.fallback) {
      this.publish({ status: 'reconnecting', rows: [], total: this.visible.total })
      this.startFallback()
    }
    const delay = Math.min(30000, 500 * 2 ** this.retries++)
    this.timer = setTimeout(() => this.connect(), delay)
  }

  private waitForPage() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.reconnect(), 15000)
    this.scheduleFallback()
  }

  private scheduleFallback() {
    // A proxy can silently swallow the upgrade or a subscription frame.
    // Further scrolling must not postpone the first HTTP attempt.
    if (!this.fallback && this.snapshotTimer === undefined) {
      this.snapshotTimer = setTimeout(() => this.startFallback(), 1000)
    }
  }

  private resume = () => {
    if (!document.hidden) void this.snapshot()
  }

  private startFallback() {
    document.addEventListener('visibilitychange', this.resume)
    window.addEventListener('online', this.resume)
    void this.snapshot()
  }

  private stopFallback() {
    clearTimeout(this.snapshotTimer)
    this.snapshotTimer = undefined
    this.snapshotRetries = this.savedVersion = 0
    this.fallback?.abort()
    this.fallback = undefined
    document.removeEventListener('visibilitychange', this.resume)
    window.removeEventListener('online', this.resume)
  }

  private retrySnapshot(error?: unknown) {
    // Keep confirmed results during a failed refresh of the same selection.
    // A different search must not show the previous query's rows as its own.
    const confirmed = this.visible.status === 'ready' && hashKey([this.visible.query]) === this.desired.key
    if (!confirmed && error !== undefined) {
      const retry = () => {
        if (this.visible.retry === retry && this.fallback) void this.snapshot()
      }
      // Keep the virtual scroll height while the reconnect placeholder is visible.
      const total = this.visible.status === 'reconnecting' ? this.visible.total : undefined
      this.publish({ status: 'reconnecting', rows: [], total, cursor: this.visible.cursor, error, retry })
    }
    const delay = Math.min(30000, 1000 * 2 ** this.snapshotRetries++)
    this.snapshotTimer = setTimeout(() => void this.snapshot(), delay)
  }

  private outdated(cursor: number, page: RecordPage) {
    return cursor < (this.visible.cursor ?? 0) || this.savedVersion > (page.rows[0]?.version ?? 0)
  }

  private async snapshot() {
    clearTimeout(this.snapshotTimer)
    this.fallback?.abort()
    if (this.visible.retry) this.publish({ ...this.visible, retry: undefined })
    const controller = this.fallback = new AbortController()
    const { signal } = controller
    this.snapshotTimer = setTimeout(() => {
      controller.abort()
      this.retrySnapshot(new RecordRequestError(408))
    }, 15000)
    const { object, id, csrfToken } = this.identity
    const { query } = this.desired
    let response: unknown
    try {
      response = await request('live/snapshot', { method: 'POST', body: { object, id, query }, csrfToken }, signal)
    } catch (error) {
      if (signal.aborted) return
      clearTimeout(this.snapshotTimer)
      if (error instanceof RecordRequestError) {
        if ([401, 403, 404].includes(error.status)) return this.reset('revoked', error)
        if (error.status === 409) return this.reset('resync', error)
        if ([400, 413, 422].includes(error.status)) return this.reset('invalid', error)
      }
      return this.retrySnapshot(error)
    }
    if (signal.aborted) return
    clearTimeout(this.snapshotTimer)
    try {
      const message = frame.parse(response)
      if (message.type === 'unavailable') return this.retrySnapshot(new RecordRequestError(503, 'records_unavailable'))
      if (message.type === 'resync' || message.type === 'revoked') return this.reset(message.type)
      if (message.type !== 'ready' || !message.page || message.selection !== 1) return this.reset('invalid')
      const { cursor, selection, page } = message
      const data = applyPage(undefined, page, id)
      if (this.outdated(cursor, data)) return this.retrySnapshot()
      this.snapshotRetries = 0
      this.publish({ status: 'ready', query, cursor, selection, ...data })
    } catch {
      this.reset('invalid')
    }
  }

  connect() {
    this.waitForPage()
    try {
      this.socket = subscribeLive(this.identity.csrfToken, {
        subscribe: () => {
          this.sent = this.desired
          const { object, id } = this.identity
          return { object, id, query: this.sent.query }
        },
        message: value => {
          try { this.receive(frame.parse(value)) } catch { this.reset('invalid') }
        },
        disconnected: () => this.reconnect(),
      })
    } catch {
      this.reconnect()
    }
  }

  private show(snapshot: Snapshot) {
    if (this.fallback && this.outdated(snapshot.cursor, snapshot)) return this.reconnect()
    this.stopFallback()
    this.retries = 0
    const { key: _, ...data } = snapshot
    this.publish({ status: 'ready', ...data })
  }

  select(next: Selection) {
    this.desired = next
    this.refresh()
    // A scroll can return to A while B is pending. A may have received
    // updates while hidden, so resume from the server snapshot right away.
    if (this.server?.key === next.key) this.show(this.server)
    // Leaving A again can require a new HTTP deadline while B is still in flight.
    else if (this.sent) this.scheduleFallback()
    else if (this.server) this.send()
  }

  private send() {
    const { query } = this.desired
    this.sent = this.desired
    this.waitForPage()
    this.socket!.send({ query })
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
          socket?.send({ field })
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

// Creation, lifecycle commands and minimal receipts do not include a normal
// field-write acknowledgement. Refresh affected HTTP readers explicitly.
export function refreshLiveRecords({ object, id, csrfToken }: Identity) {
  for (const stream of streams) {
    if (stream.matches({ object, csrfToken }) || id && stream.matches({ object, id, csrfToken })) stream.refresh()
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
