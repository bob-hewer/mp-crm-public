import { useLingui } from '@lingui/react'
import { QueryClientContext, skipToken, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { createContext, useContext, useEffect } from 'react'
import { z } from 'zod'
import { IAMError, readProfile, signOut, type BrowserSession } from '../iam'
import { RecordRequestError, request } from '../records'
import { describeIssue, feedbackLabels } from '../ui/feedback/messages'
import { defaultAppearance } from '../ui/control-appearance'
import { explainReason, snapshot, type Report } from './diagnostic-snapshot'
import { catalog, recordSchema, translateCatalog, translateSchema, type Schema } from './schema'

const authKey = ['web', 'iam', 'auth'] as const

export function useAccount(session: BrowserSession) {
  const client = useQueryClient()
  const queryKey = ['web', 'profile', session.subjectId]
  const profile = useQuery({
    ...quiet, queryKey,
    queryFn: async ({ signal }) => {
      const result = await readProfile(signal)
      const current = client.getQueryData<typeof result>(queryKey)
      return current?.subjectId === result.subjectId && current.version > result.version ? current : result
    },
    refetchOnWindowFocus: false,
  })
  // Another tab can replace the cookie between reading auth and the profile.
  // Never render that response under the previous user's session.
  const changed = profile.data !== undefined && profile.data.subjectId !== session.subjectId
  const expired = profile.error instanceof IAMError && profile.error.status === 401
  useEffect(() => {
    if (changed || expired) void client.invalidateQueries({ queryKey: authKey })
  }, [changed, expired, client])

  const logout = useMutation({
    mutationFn: () => signOut(session.csrfToken),
    ...quiet,
    onSuccess: () => client.resetQueries({ queryKey: authKey }),
    onError: error => {
      if (error instanceof IAMError && (error.status === 401 || error.status === 403)) {
        return client.invalidateQueries({ queryKey: authKey })
      }
    },
  })

  return { profile, failed: profile.isError || changed, logout }
}

export type Screen = { dark: boolean; csrfToken: string; schema: Schema }
export const quiet = { retry: false, gcTime: 0, networkMode: 'always' } as const

export function catalogQuery(subject: string | undefined, locale: string) {
  return {
    ...quiet, queryKey: ['crm', 'catalog', subject],
    select: (data: z.infer<typeof catalog>) => translateCatalog(data, locale),
    queryFn: async ({ signal }: { signal: AbortSignal }) => catalog.parse(await request('records', { method: 'GET' }, signal)),
  }
}

export function schemaQuery(subject: string | undefined, object: string, locale: string) {
  return {
    ...quiet, queryKey: ['crm', 'schema', subject, object],
    select: (data: Schema) => translateSchema(data, locale),
    queryFn: async ({ signal }: { signal: AbortSignal }) => recordSchema.extend({ object: z.literal(object) }).parse(
      await request('records/' + object + '/schema', { method: 'GET' }, signal)),
  }
}

// The authenticated route remounts on a subject change. Use that identity
// for shared cache entries without adding session tokens to query keys.
export function useSubject() {
  const client = useQueryClient()
  return client.getQueryData<BrowserSession>(authKey)?.subjectId
}

export function useLabels(dark: boolean) {
  const { i18n } = useLingui()
  const t = (id: string) => i18n._('crm.' + id)
  const input = { ...defaultAppearance, dark }
  const action = { ...input, size: 'sm', variant: 'ghost', tone: 'content' } as const
  const primary = { ...action, variant: 'solid', tone: 'accent' } as const
  const client = useContext(QueryClientContext)
  const subject = client?.getQueryData<BrowserSession>(authKey)?.subjectId
  function problem(reason: unknown) {
    const locale = i18n.locale === 'ru' ? 'ru' : 'en'
    const feedback = feedbackLabels(locale)
    if (reason instanceof RecordRequestError) {
      if (reason.code === 'http_record_too_large') return i18n._('workflows.httpRecordTooLarge')
      if (reason.status === 409) return t('conflict')
      if ([401, 403, 404].includes(reason.status)) return t('denied')
      if (reason.status >= 500) return feedback('serviceFailure')
      if (reason.status === 400 || reason.status === 422) {
        const event = reason.diagnostic
        const report = event && (client?.getQueryData<Report[]>(['crm', 'diagnostics', subject])?.find(item => item.eventId === event.eventId) ??
          snapshot(event, client, subject))
        const lines = report?.reasons.map(({ code, params, row, labels, environment }) => {
          const message = [labels?.[locale], explainReason({ code, params, environment }, locale, id => i18n._(id))].filter(Boolean).join(' · ')
          return row ? feedback('rowMessage', { row, message }) : message
        }) ?? reason.issues.map(item => describeIssue(item, feedback))
        if (report?.truncated) lines.push(i18n._('operations.truncated') + (report.additional ? ' · +' + report.additional : ''))
        return lines.length ? lines.join(' ') : feedback('missingReason')
      }
    }
    if (reason instanceof TypeError) return feedback('networkFailure')
    return t('error')
  }
  return { t, i18n, input, action, primary, problem }
}

export function useSessionCheck() {
  const client = useQueryClient()
  useEffect(() => {
    const handle = (error: unknown) => {
      if (error instanceof RecordRequestError && [401, 403].includes(error.status)) {
        void client.invalidateQueries({ queryKey: authKey })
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
export async function readCapabilities({ schema, csrfToken }: Pick<Screen, 'schema' | 'csrfToken'>, ids: string[], trash = false, signal?: AbortSignal) {
  const result = capabilities.parse(await request('records/' + schema.object + '/capabilities', {
    method: 'POST', csrfToken, body: trash ? { ids, trash } : { ids },
  }, signal))
  if (schema.revision !== result.revision) throw new RecordRequestError(409)
  return result.items
}

export const RightsRevision = createContext<number | undefined>(undefined)

// Keep a short handoff window between a closing menu and its editor. A change in subject, row,
// schema or board scope gets a new entry. ACL events invalidate rights.
export function rightsKey(subject: string | undefined, acl: number | undefined, schema: Schema | undefined, ids: string[], versions: readonly number[] | undefined, trash: boolean, scope?: object) {
  return ['crm', 'rights', schema?.object, schema?.revision, subject, acl, ids, versions, trash, scope]
}

export function useCapabilities(screen: Screen | undefined, ids: string[], trash = false, version?: number | readonly number[]) {
  return useQuery({
    ...quiet, gcTime: version === undefined ? 0 : 15000, staleTime: version === undefined ? 0 : Infinity,
    queryKey: rightsKey(useSubject(), useContext(RightsRevision), screen?.schema, ids, typeof version === 'number' ? [version] : version, trash),
    queryFn: !screen || !ids.length ? skipToken : ({ signal }) => readCapabilities(screen, ids, trash, signal),
  })
}
