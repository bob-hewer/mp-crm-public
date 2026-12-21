import { useEffect, useState } from 'react'
import { z } from 'zod'
import { request } from '../records'

const root = 'admin/storage/oauth/'
const provider = z.enum(['google_drive', 'yandex_disk'])
const result = z.object({
  type: provider, name: z.string(), connectionId: z.guid().optional(),
  result: z.enum(['ready', 'cancelled', 'failed']), draftId: z.string().min(1).optional(),
}).refine(value => (value.result === 'ready') === !!value.draftId)
export type OAuthReturn = z.infer<typeof result>

export async function oauthProviders(signal: AbortSignal) {
  return provider.array().parse(await request('admin/storage/oauth', { method: 'GET' }, signal))
}

export async function startOAuth(csrfToken: string, type: string, name: string, connectionId?: string) {
  const input = { type, name, connectionId }
  const { url } = z.object({ url: z.url({ protocol: /^https$/ }) }).parse(await request(root + 'start',
    { method: 'POST', csrfToken, body: input }))
  return url
}

// Clear the one-time reference synchronously, also preventing a repeated
// exchange when StrictMode remounts effects. Never cache the setup draft.
export function useOAuthReturn(enabled: boolean, csrfToken: string, open: (value: OAuthReturn) => void) {
  const [state, setState] = useState<'waiting' | 'failed'>()
  useEffect(() => {
    if (!enabled || !window.location.hash.startsWith('#oauth=')) return
    const returnId = window.location.hash.slice('#oauth='.length)
    window.history.replaceState(window.history.state, '', window.location.pathname + window.location.search)
    if (returnId === 'failed') return setState('failed')
    setState('waiting')
    void request(root + 'resume', { method: 'POST', csrfToken, body: { returnId } }).then(value => {
      open(result.parse(value))
      setState(undefined)
    }).catch(() => setState('failed'))
  }, [enabled, csrfToken, open])
  return state
}
