import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useEffect, useState } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { indexes } from './BuilderIndexes'
import { computed, type Definition, type Publication } from './builder-model'
import { run } from './jobs-model'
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
    if (!old && !computed.has(field.type ?? '')) return false
    if (computed.has(field.type ?? '') && field.settings?.materialized === true) {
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
// independently checks the session on every status read.
export function useBuilderPlan(object: string | undefined, csrfToken: string) {
  const subject = useSubject()
  const client = useQueryClient()
  const key = subject && object && 'mpcrm.schema-plan.' + subject + '.' + object
  const [id, select] = useState<string | undefined>(() => {
    try {
      return key ? z.guid().safeParse(sessionStorage.getItem(key)).data : undefined
    } catch { return undefined }
  })
  const remember = useCallback((job?: string) => {
    select(job)
    if (!key) return
    try {
      if (job) sessionStorage.setItem(key, job)
      else sessionStorage.removeItem(key)
    } catch {
      // Restricted storage still permits monitoring until navigation.
    }
  }, [key])
  const start = useMutation({
    ...quiet,
    mutationFn: async ({ revision, objects }: Publication) => plan.parse(await request('admin/metadata', {
      method: 'POST', csrfToken, body: { revision, objects, background: true },
    })),
    onSuccess: job => remember(job.id),
  })
  const status = useQuery({
    ...quiet,
    enabled: !!id,
    queryKey: ['crm', 'jobs', subject, 'jobs/' + id],
    queryFn: async ({ signal }) => plan.extend({ id: z.literal(id) }).parse(await request('jobs/' + id, { method: 'GET' }, signal)),
    refetchInterval: query => {
      const job = query.state.data
      return query.state.error || !job || job.state === 'running' || job.state === 'queued' ? 2000 : false
    },
  })
  useEffect(() => {
    if (status.data?.state !== 'succeeded') return
    void client.invalidateQueries({ queryKey: ['crm', 'builder'], refetchType: 'none' })
    void client.invalidateQueries({ queryKey: ['crm', 'catalog'] })
    void client.invalidateQueries({ queryKey: ['crm', 'schema'] })
  }, [client, status.data?.state])
  const forget = useCallback(() => { remember(); start.reset() }, [remember, start.reset])
  return { id, start, status, forget }
}
