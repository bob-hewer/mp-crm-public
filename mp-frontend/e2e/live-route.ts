import { expect, type Page, type WebSocketRoute } from '@playwright/test'
import { z } from 'zod'

export type LiveStream = Pick<WebSocketRoute, 'onMessage' | 'onClose' | 'send' | 'close'>
type Handlers = {
  message?: Parameters<LiveStream['onMessage']>[0]
  close?: Parameters<LiveStream['onClose']>[0]
}

const incoming = z.looseObject({ stream: z.int().positive() })
const outgoing = z.record(z.string(), z.unknown())

// During reconnect scenarios both transports can be down. A missing Vite
// route returns 404, which means the record is no longer accessible.
export async function unavailableSnapshots(page: Page, object: string, csrfToken: string) {
  await page.route('**/api/web/live/snapshot', route => {
    const request = route.request()
    expect(request.method()).toBe('POST')
    expect(request.headers()['x-csrf-token']).toBe(csrfToken)
    expect(request.postDataJSON()).toMatchObject({ object, query: expect.any(Object) })
    return route.fulfill({ status: 503, json: { error: 'unavailable' } })
  })
}

// Each scenario owns its subscription state (cursor, selection and listeners).
// The transport alone adds and removes the stream identifier.
export async function routeLive(page: Page, subscribe: (stream: LiveStream) => void) {
  await page.routeWebSocket('**/api/web/live', socket => {
    const streams = new Map<number, Handlers>()
    let last = 0
    function disconnect(code?: number, reason?: string) {
      for (const handlers of streams.values()) handlers.close?.(code, reason)
      streams.clear()
    }
    socket.onClose(disconnect)
    socket.onMessage(data => {
      const { stream, ...frame } = incoming.parse(JSON.parse(String(data)))
      const active = streams.get(stream)
      if (active) {
        if (frame.unsubscribe === true) {
          if (Object.keys(frame).length !== 1) throw Error('Unexpected unsubscribe payload')
          streams.delete(stream)
          active.close?.(1000, undefined)
          return
        }
        if (Object.keys(frame).length !== 1 || !('field' in frame || 'query' in frame)) throw Error('Unexpected stream update')
        return active.message?.(JSON.stringify(frame))
      }
      if (stream <= last || typeof frame.csrfToken !== 'string') throw Error('Invalid live subscription')
      last = stream
      const handlers: Handlers = {}
      streams.set(stream, handlers)
      subscribe({
        onMessage(handler) { handlers.message = handler },
        onClose(handler) { handlers.close = handler },
        send(message) {
          socket.send(JSON.stringify({ ...outgoing.parse(JSON.parse(String(message))), stream }))
        },
        // Simulating a dropped connection affects every subscription in the tab.
        close(options) {
          disconnect(options?.code, options?.reason)
          return socket.close(options)
        },
      })
      return handlers.message?.(JSON.stringify(frame))
    })
  })
}
