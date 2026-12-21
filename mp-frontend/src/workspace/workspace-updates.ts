import { onlineManager, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent } from 'react'
import { z } from 'zod'
import type { BrowserSession } from '../iam'

const notice = z.object({
  type: z.enum(['ready', 'update', 'resync', 'revoked', 'unavailable']),
  personal: z.boolean().optional(),
  settings: z.enum(['theme', 'workspace', 'profile', 'tags', 'views', 'layout', 'tasks', 'taskLists']).array().optional(),
})

// Invalidation alone can reuse an in-flight initial read. Retire those reads
// before requesting a new authorized projection, including on empty caches.
export async function refreshQueries(client: QueryClient, ...prefixes: string[][]) {
  const filter = { predicate: ({ queryKey }: { queryKey: readonly unknown[] }) =>
    prefixes.some(prefix => prefix.every((key, i) => queryKey[i] === key)) }
  await client.cancelQueries(filter)
  await client.invalidateQueries(filter)
}

// One personal subscription per authenticated workspace. It survives route
// changes, including screens which have no record subscriptions of their own.
export function useWorkspaceUpdates({ csrfToken, subjectId }: BrowserSession, enabled: boolean, refreshTheme: () => unknown) {
  const client = useQueryClient()
  const theme = useEffectEvent(refreshTheme)
  useEffect(() => {
    if (!enabled) return
    const url = new URL('/api/web/live', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    let socket: WebSocket | undefined
    let timer: ReturnType<typeof setTimeout>
    let failures = 0
    let stopped = false
    const auth = ['web', 'iam', 'auth']
    const workspace = ['web', 'workspace', subjectId]
    const profile = [['web', 'profile', subjectId], ['web', 'profile-avatar', subjectId]]
    function update({ type, settings = [], personal }: z.infer<typeof notice>) {
      if (type === 'unavailable') return reconnect()
      if (type === 'revoked') {
        close()
        void client.resetQueries({ queryKey: auth })
        return
      }
      if (type === 'ready') {
        clearTimeout(timer)
        failures = 0
      }
      // An initial read can predate the subscription. Reconnects and missed
      // changes between LISTEN and the next snapshot use this same barrier.
      if (type === 'ready' || type === 'resync') {
        void refreshQueries(client, workspace, ...profile, ['crm'])
        theme()
        return
      }
      const keys: string[][] = []
      if (personal) keys.push(['crm', 'notifications'], ['crm', 'favorites'])
      for (const section of settings) {
        switch (section) {
          case 'taskLists':
            keys.push(['crm', 'planning', 'lists'],
              ...['task-lists', 'task-list', 'task-catalog', 'task-type', 'taskStages'].map(key => ['crm', key]))
            break
          case 'theme': theme(); break
          case 'workspace': keys.push(workspace); break
          case 'profile': keys.push(...profile); break
          case 'tags': keys.push(['crm', 'tags'], ['crm', 'schema']); break
          case 'layout':
          case 'views': keys.push(['crm', section]); break
        }
      }
      // Scope, offsets, membership and totals belong to the authorized
      // selection. A changed row may never have been on this screen.
      if (settings.includes('tasks') || settings.includes('taskLists')) {
        keys.push(...['task-workspace', 'tasks', 'task-contexts', 'workspace-calendar', 'search', 'favorites',
          'notifications'].map(key => ['crm', key]),
          ...['calendar', 'kanban', 'analytics'].map(key => ['crm', key, 'Task']),
          ...['calendar', 'load', 'assignments', 'backlog', 'timeline', 'role-tasks'].map(key => ['crm', 'planning', key]))
      }
      if (keys.length) void refreshQueries(client, ...keys)
    }
    function close() {
      clearTimeout(timer)
      const retired = socket
      socket = undefined
      retired?.close()
    }
    function reconnect() {
      close()
      if (stopped) return
      timer = setTimeout(connect, Math.min(30000, 500 * 2 ** failures++))
    }
    function connect() {
      if (stopped) return
      close()
      try {
        const current = new WebSocket(url)
        socket = current
        timer = setTimeout(reconnect, 15000)
        current.onopen = () => {
          if (socket === current) current.send(JSON.stringify({ csrfToken }))
        }
        current.onmessage = event => {
          if (socket !== current) return
          try { update(notice.parse(JSON.parse(event.data))) } catch { reconnect() }
        }
        current.onclose = () => {
          if (socket !== current) return
          reconnect()
          // During an HTTP upgrade failure there is no revoked frame.
          if (onlineManager.isOnline() && failures === 1) void client.invalidateQueries({ queryKey: auth })
        }
      } catch { reconnect() }
    }
    // A restored tab can retain a socket that no longer has a peer. Do
    // not wait for a close event to recheck what the user may still see.
    let checked = Date.now()
    let fallback = checked
    function recheck() {
      fallback = Date.now()
      void refreshQueries(client, auth, workspace, ...profile, ['crm'])
      theme()
    }
    function resume(event?: Event) {
      if (document.hidden || !onlineManager.isOnline()) return
      const slept = Date.now() - checked > 30000
      checked = Date.now()
      recheck()
      if (slept || event?.type !== 'visibilitychange' || socket?.readyState !== WebSocket.OPEN) connect()
    }
    function restore(event: PageTransitionEvent) {
      if (event.persisted) resume(event)
    }
    const clock = setInterval(() => {
      if (document.hidden || !onlineManager.isOnline()) return
      const now = Date.now()
      if (now - checked > 30000) resume()
      // A full connection pool must not leave a tab on old permissions.
      else if (failures && now - fallback >= 30000) recheck()
      checked = now
    }, 15000)
    document.addEventListener('visibilitychange', resume)
    // A loopback CRM can be reachable even when navigator.onLine starts
    // false. Use the same offline and recovery events as workspace reads.
    const unsubscribe = onlineManager.subscribe(online => { if (online) resume() })
    window.addEventListener('pageshow', restore)
    connect()
    return () => {
      stopped = true
      close()
      clearInterval(clock)
      document.removeEventListener('visibilitychange', resume)
      unsubscribe()
      window.removeEventListener('pageshow', restore)
    }
  }, [client, csrfToken, subjectId, enabled])
}
