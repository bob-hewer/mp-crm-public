import { useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'

export function catalogWrite(kind: 'tags' | 'options') {
  return ['crm', 'catalog-write', kind] as const
}

// Each tab owns its authorized projections. A successful write announces only
// which directory changed, never its contents or a record from the writer.
export function useCatalogUpdates(subject: string) {
  const client = useQueryClient()
  useEffect(() => {
    if (!window.BroadcastChannel) return
    const channel = new BroadcastChannel('mpcrm.catalogs.' + subject)
    const unsubscribe = client.getMutationCache().subscribe(event => {
      if (event.type !== 'updated' || event.action.type !== 'success') return
      const key = event.mutation.options.mutationKey
      if (key?.[0] === 'crm' && key[1] === 'catalog-write') channel.postMessage(key[2])
    })
    channel.onmessage = ({ data }) => {
      if (data !== 'tags' && data !== 'options') return
      // Tags have their own version but also appear in object schemas.
      // Layouts and revision-bound builder queries follow the new schema.
      const entries = data === 'tags' ? ['tags', 'schema'] : ['builder', 'catalog', 'schema']
      for (const entry of entries) {
        const query = { queryKey: ['crm', entry, subject] }
        // Even a first read with no cached data can predate the notification.
        void client.cancelQueries(query).then(() => client.invalidateQueries(query))
      }
    }
    return () => { unsubscribe(); channel.close() }
  }, [client, subject])
}
