import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { indexes } from './BuilderIndexes'
import { computed, type Definition, type Publication } from './builder-model'
import { run } from './jobs-model'
import { useOperations } from './Operations'
import { quiet, useSubject } from './runtime'

const plan = run.extend({ kind: z.literal('schema_plan') })

// Offer the asynchronous option for stored calculations and new indexes
// on an existing object. Go decides whether the whole transition is safe.
export function preparationAvailable(source: Definition, next: Definition) {
  if (source.settings?.archived || next.settings?.archived ||
    JSON.stringify(source.relations) !== JSON.stringify(next.relations)) return false
  let stored = false
  for (const [key, field] of Object.entries(next.fields ?? {})) {
    const old = source.fields?.[key]
    if (old && old.type !== field.type || !!old?.settings?.archived !== !!field.settings?.archived) return false
    if (!old && !computed.has(field.type)) return false
    if (computed.has(field.type) && field.settings?.materialized === true) {
      const calculation = field.type === 'expression' ? 'expressionTemplate' : 'calculation'
      if (!old?.settings?.materialized || JSON.stringify(field.settings[calculation]) !== JSON.stringify(old.settings[calculation])) stored = true
    }
  }
  const previous = indexes.safeParse(source.settings?.indexes ?? {}).data
  const proposed = indexes.safeParse(next.settings?.indexes ?? {}).data
  if (!previous || !proposed) return false
  const before = previous.groups?.map(group => group.fields) ?? []
  const after = proposed.groups?.map(group => group.fields) ?? []
  if (JSON.stringify(before) !== JSON.stringify(after)) return false
  const byField = new Map(previous.fields?.map(index => [index.field, index]))
  let added = false
  for (const index of proposed.fields ?? []) {
    const old = byField.get(index.field)
    if (!!old?.unique !== !!index.unique || old?.dedup && !index.dedup) return false
    if (!old || index.dedup && !old.dedup) added = true
    byField.delete(index.field)
  }
  return !byField.size && (stored || added)
}

// Remember only the job identity in the submitting tab. The owner endpoint
// independently checks the session on every status read and cancellation.
export function useBuilderPlan(object: string | undefined, csrfToken: string) {
  const subject = useSubject()
  const key = subject && object && 'mpcrm.schema-plan.' + subject + '.' + object
  const [id, select] = useState<string | undefined>(() => {
    try {
      return key ? z.guid().safeParse(sessionStorage.getItem(key)).data : undefined
    } catch { return undefined }
  })
  function remember(job?: string) {
    select(job)
    if (!key) return
    try {
      if (job) sessionStorage.setItem(key, job)
      else sessionStorage.removeItem(key)
    } catch {
      // Restricted storage still permits monitoring until navigation.
    }
  }
  const start = useMutation({
    ...quiet,
    mutationFn: async ({ revision, objects }: Publication) => plan.parse(await request('admin/metadata', {
      method: 'POST', csrfToken, body: { revision, objects, background: true },
    })),
    onSuccess: job => remember(job.id),
  })
  return { id, start, forget: () => { remember(); start.reset() } }
}

export function BuilderPlan({ id, dark, csrfToken, back, published }: {
  id: string; dark: boolean; csrfToken: string; back: () => void; published: () => void
}) {
  const { op, action, primary, t, i18n, problem } = useOperations(dark)
  const b = (key: string) => i18n._('builder.' + key)
  const subject = useSubject()
  const path = 'jobs/' + id
  const client = useQueryClient()
  const [confirm, ask] = useState(false)
  const status = useQuery({
    ...quiet,
    queryKey: ['crm', 'jobs', subject, path],
    queryFn: async ({ signal }) => plan.extend({ id: z.literal(id) }).parse(await request(path, { method: 'GET' }, signal)),
    refetchInterval: query => {
      const job = query.state.data
      return !query.state.error && job && (job.state === 'running' || job.state === 'queued') ? 2000 : false
    },
  })
  const cancel = useMutation({
    ...quiet,
    mutationFn: async () => plan.parse(await request(path, { method: 'DELETE', csrfToken })),
    onSettled: async () => { await status.refetch() },
  })
  const job = status.data
  useEffect(() => {
    if (job?.state !== 'succeeded') return
    // Keep the receipt on screen until acknowledged, but don't leave stale
    // schemas in the cache if the user picks a different route instead.
    void client.invalidateQueries({ queryKey: ['crm', 'builder'], refetchType: 'none' })
    void client.invalidateQueries({ queryKey: ['crm', 'catalog'] })
    void client.invalidateQueries({ queryKey: ['crm', 'schema'] })
  }, [client, job?.state])
  const active = job?.state === 'queued' || job?.state === 'running'
  const error = status.error ?? (active && cancel.error)
  const busy = status.isFetching || cancel.isPending
  const gone = status.error instanceof RecordRequestError && [403, 404].includes(status.error.status)
  return <section className="grid min-w-0 gap-3">
    <h2 className="font-semibold">{op('schema_plan')}</h2>
    <CrmValue widthUnits="full" fieldType="text" label={op('id')} value={id} />
    {error && <Alert dark={dark} tone="error" title={problem(error)} />}
    {!job && status.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
    {job && !gone && <Alert dark={dark} tone={active ? 'info' : job.state === 'succeeded' ? 'success' : 'error'}
      title={op(job.state) + ' · ' + op('processed') + ' ' + job.processed.toLocaleString(i18n.locale)}
      description={active ? b('planPending') : job.state === 'succeeded' ? b('planPublished') :
        [b('planFailure'), job.lastError].filter(Boolean).join(' · ')} />}
    <div className="flex flex-wrap justify-end gap-2">
      {(active || status.isError) && <ButtonControl label={t('reload')} appearance={action}
        disabled={busy} onClick={() => void status.refetch()} />}
      {active && !status.isError && <ButtonControl label={b('planCancel')} appearance={action}
        disabled={cancel.isPending} onClick={() => ask(true)} />}
      {(gone || job && !active && job.state !== 'succeeded') &&
        <ButtonControl label={t('back')} appearance={action} disabled={busy} onClick={back} />}
      {job?.state === 'succeeded' && <ButtonControl label={b('openPublished')} appearance={primary} onClick={published} />}
    </div>
    <MessageDialog dark={dark} open={active && confirm} onClose={() => ask(false)} title={b('planConfirm')} size="md"
      tone="warning" cancelLabel={t('back')} confirm={{ label: b('planCancel'), onClick: () => { ask(false); cancel.mutate() } }} />
  </section>
}
