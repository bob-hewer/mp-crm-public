import { useLingui } from '@lingui/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect } from 'react'
import { z } from 'zod'
import type { BrowserSession } from '../iam'
import { RecordRequestError, request } from '../records'
import { defaultAppearance } from '../ui/control-appearance'
import type { Schema } from './schema'

export type Screen = { dark: boolean; csrfToken: string; schema: Schema }
export const quiet = { retry: false, gcTime: 0, networkMode: 'always' } as const

// The authenticated route remounts on a subject change. Use that identity
// for shared cache entries without adding session tokens to query keys.
export function useSubject() {
  const client = useQueryClient()
  return client.getQueryData<BrowserSession>(['web', 'iam', 'auth'])?.subjectId
}

export function useLabels(dark: boolean) {
  const { i18n } = useLingui()
  const t = (id: string) => i18n._('crm.' + id)
  const input = { ...defaultAppearance, dark }
  const action = { ...input, size: 'sm', variant: 'ghost', tone: 'content' } as const
  const primary = { ...action, variant: 'solid', tone: 'accent' } as const
  function problem(reason: unknown) {
    if (reason instanceof RecordRequestError) {
      if (reason.status === 409) return t('conflict')
      if ([401, 403, 404].includes(reason.status)) return t('denied')
    }
    return t('error')
  }
  return { t, i18n, input, action, primary, problem }
}

export function useSessionCheck() {
  const client = useQueryClient()
  useEffect(() => {
    const handle = (error: unknown) => {
      if (error instanceof RecordRequestError && [401, 403].includes(error.status)) {
        void client.invalidateQueries({ queryKey: ['web', 'iam', 'auth'] })
      }
    }
    const reads = client.getQueryCache().subscribe(event => {
      if (event.type === 'updated' && event.action.type === 'error') handle(event.action.error)
    })
    const writes = client.getMutationCache().subscribe(event => {
      if (event.type === 'updated' && event.action?.type === 'error') handle(event.action.error)
    })
    return () => { reads(); writes() }
  }, [client])
}

export const capabilities = z.object({
  revision: z.string(),
  items: z.array(z.object({ id: z.guid(), version: z.int(), actions: z.string().array() })),
})
export function useCapabilities({ schema, csrfToken }: Screen, ids: string[], trash = false, version?: number) {
  return useQuery({
    ...quiet, enabled: ids.length > 0, queryKey: ['crm', 'rights', schema.object, schema.revision, ids, trash, version],
    queryFn: async ({ signal }) => {
      const result = capabilities.parse(await request('records/' + schema.object + '/capabilities', {
        method: 'POST', csrfToken, body: trash ? { ids, trash } : { ids },
      }, signal))
      if (schema.revision !== result.revision) throw new RecordRequestError(409)
      return result.items
    },
  })
}
