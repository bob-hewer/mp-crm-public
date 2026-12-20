import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent } from 'react'
import { z } from 'zod'
import { objectKey } from './schema'
import { refreshQueries } from './workspace-updates'

export type Membership = { object: string; field: string; id: string; version: number }

export const scope = z.object({
  revision: z.string(), acl: z.int().nonnegative(), cursor: z.int().nonnegative(), objects: objectKey.array(),
})
const frame = z.object({
  type: z.enum(['ready', 'update', 'revoked', 'resync', 'unavailable']),
  cursor: z.int().optional(), changes: z.array(z.unknown()).optional(),
})

// HTTP projections cover more than one live table window. Follow the journal
// for the published dependencies, including rows outside the visible groups.
export function usePresentationUpdates(current: z.infer<typeof scope> | undefined, csrfToken: string,
  refresh: (object?: string) => void, mode: 'periodic' | 'changes' = 'periodic') {
  const client = useQueryClient()
  const reload = useEffectEvent(refresh)
  const last = useEffectEvent(() => current?.cursor ?? 0)
  const objects = current?.objects.join(',')
  useEffect(() => {
    if (!objects) return
    let disposed = false
    const reset = () => {
      if (disposed) return
      disposed = true
      void client.invalidateQueries({ queryKey: ['web', 'iam', 'auth'] })
      void client.resetQueries({ queryKey: ['crm'] })
    }
    const url = new URL('/api/web/live', window.location.href)
    url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
    // Leave room under the account's eight-connection limit for cards and
    // other views. A periodic reread also covers larger plans and clock rules.
    const sockets = objects.split(',').slice(0, 4).map(object => {
      let socket: WebSocket | undefined
      let timer: ReturnType<typeof setTimeout>
      let failures = 0
      function reconnect() {
        socket?.close()
        socket = undefined
        if (!disposed) timer = setTimeout(connect, Math.min(30000, 1000 * 2 ** failures++))
      }
      function connect() {
        if (disposed) return
        try {
          const stream = new WebSocket(url)
          socket = stream
          const after = last()
          stream.onopen = () => {
            if (!disposed && socket === stream) stream.send(JSON.stringify({ csrfToken, object, after }))
          }
          stream.onmessage = event => {
            if (disposed || socket !== stream) return
            try {
              const data = frame.parse(JSON.parse(event.data))
              if (data.type === 'revoked') return reset()
              // Unlike a projected table, a journal stream remains active
              // after resync. Refresh in place to preserve open editors.
              if (data.type === 'resync') {
                void refreshQueries(client, ['web', 'iam', 'auth'], ['web', 'workspace'], ['crm'])
                return
              }
              if (data.type === 'unavailable') return reconnect()
              const catchUp = data.type === 'ready' && (failures > 0 || data.cursor !== after)
              failures = 0
              if (catchUp || data.changes?.length) reload(object)
            } catch { reconnect() }
          }
          stream.onclose = () => { if (!disposed && stream === socket) reconnect() }
        } catch { reconnect() }
      }
      connect()
      return () => { clearTimeout(timer); socket?.close() }
    })
    const timer = mode === 'periodic' ? setInterval(() => { if (!disposed && !document.hidden) reload() }, 15000) : undefined
    return () => {
      disposed = true
      clearInterval(timer)
      sockets.forEach(close => close())
    }
  }, [client, csrfToken, objects, current?.revision, current?.acl, mode])
}
