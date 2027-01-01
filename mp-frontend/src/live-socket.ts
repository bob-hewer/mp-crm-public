type Subscriber = {
  subscribe: () => object
  message: (frame: unknown) => void
  disconnected: () => void
}

export type LiveChannel = {
  readonly opened: boolean
  send: (frame: { field: string } | { query: object }) => void
  close: () => void
}

// The browser module belongs to a single tab. Never join two sessions, even
// during the brief overlap between login and cleanup of the previous screen.
const connections = new Map<string, Connection>()
let nextStream = 1

class Connection {
  private readonly socket: WebSocket
  private opened = false
  private channels = new Map<number, Subscriber>()

  constructor(private csrfToken: string) {
    const url = new URL('/api/web/live', window.location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = this.socket = new WebSocket(url)
    socket.onopen = () => {
      this.opened = true
      for (const [stream, subscriber] of this.channels) this.start(stream, subscriber)
    }
    socket.onmessage = event => {
      let frame: unknown
      try { frame = JSON.parse(event.data) } catch { return this.disconnect() }
      if (!frame || typeof frame !== 'object' || !('stream' in frame) || typeof frame.stream !== 'number'
        || !Number.isSafeInteger(frame.stream) || frame.stream < 1) return this.disconnect()
      // An update can cross unsubscribe on the wire. Stream IDs are never reused.
      this.channels.get(frame.stream)?.message(frame)
    }
    socket.onclose = socket.onerror = () => this.disconnect()
  }

  private start(stream: number, subscriber: Subscriber) {
    this.send(stream, { ...subscriber.subscribe(), csrfToken: this.csrfToken })
  }

  private send(stream: number, frame: object) {
    try { this.socket.send(JSON.stringify({ ...frame, stream })) }
    catch {
      // A stream added to an open socket must receive its handle before its
      // owner can be notified of a synchronous send failure.
      queueMicrotask(() => this.disconnect())
    }
  }

  disconnect() {
    if (connections.get(this.csrfToken) !== this) return
    connections.delete(this.csrfToken)
    this.socket.close()
    const subscribers = [...this.channels.values()]
    this.channels.clear()
    for (const subscriber of subscribers) subscriber.disconnected()
  }

  join(subscriber: Subscriber): LiveChannel {
    const stream = nextStream++
    this.channels.set(stream, subscriber)
    if (this.opened) this.start(stream, subscriber)
    const connection = this
    return {
      get opened() { return connection.opened && connection.channels.has(stream) },
      send: frame => {
        if (this.opened && this.channels.has(stream)) this.send(stream, frame)
      },
      close: () => {
        if (!this.channels.delete(stream)) return
        if (this.opened) this.send(stream, { unsubscribe: true })
        if (!this.channels.size) this.disconnect()
      },
    }
  }
}

export function subscribeLive(csrfToken: string, subscriber: Subscriber) {
  let connection = connections.get(csrfToken)
  if (!connection) {
    connection = new Connection(csrfToken)
    connections.set(csrfToken, connection)
  }
  return connection.join(subscriber)
}

// On tab restoration the browser may still report OPEN for a dead peer.
export function disconnectLive(csrfToken: string) {
  connections.get(csrfToken)?.disconnect()
}
