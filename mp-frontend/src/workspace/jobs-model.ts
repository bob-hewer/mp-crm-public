import { useLingui } from '@lingui/react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { diagnosticEvent } from '../diagnostics'
import { z } from 'zod'
import { issue, request } from '../records'
import { quiet, useSubject } from './runtime'
import { catalog, translateCatalog } from './schema'

export const states = ['queued', 'running', 'succeeded', 'failed', 'canceled'] as const
const id = z.guid()
const group = z.string().regex(/^[a-z][a-z0-9_]*$/)
const count = z.int().nonnegative()
const timing = z.object({ enabled: z.boolean(), cron: z.string(), timezone: z.string(), nextRun: z.string().nullable() })
export const groups = timing.extend({ id: group, queues: count }).array()
export const schedules = timing.extend({ id, group, kind: z.string(), subjectId: z.union([id, z.literal('')]) }).array()
export const queues = z.object({ id, group, jobId: id.optional() }).array()
export const statistics = z.object({
  group, queued: count, running: count, succeeded: count, failed: count, canceled: count,
  oldestQueuedAt: z.string().optional(), oldestAgeSeconds: count,
}).array()
export const rowFailure = z.object({
  row: z.int().positive(), sourceRow: z.int().min(2).optional(), issues: issue.array().optional(),
})
export const run = z.object({
  id, group, kind: z.string(), state: z.enum(states), attempts: count, processed: count, createdAt: z.string(),
  runAt: z.string().optional(), queueId: id.optional(), scheduleId: id.optional(),
  canCancel: z.literal(true).optional(),
  lastError: z.string().optional(), lastFailureAt: z.string().optional(),
  diagnostic: diagnosticEvent.optional().catch(undefined), rowFailure: rowFailure.optional(),
})
export type Run = z.infer<typeof run>
export type Schedule = z.infer<typeof schedules>[number]
export type Group = z.infer<typeof groups>[number]
export type Timing = Pick<Group, 'enabled' | 'cron' | 'timezone'>

export function useJobData<T>(path: string, schema: z.ZodType<T>, enabled = true, onRead?: (data: T) => void) {
  const subject = useSubject()
  return useQuery({
    ...quiet, queryKey: ['crm', 'jobs', subject, path], enabled,
    queryFn: async ({ signal }) => {
      const data = schema.parse(await request(path, { method: 'GET' }, signal))
      onRead?.(data)
      return data
    },
  })
}

export function useRefreshJobs() {
  const client = useQueryClient()
  const subject = useSubject()
  return () => client.invalidateQueries({ queryKey: ['crm', 'jobs', subject] })
}

const handlers = new Set([
  'record_import', 'record_export', 'record_batch', 'trash_retention', 'publish_imported_roles', 'schema_plan',
  'workflow_step', 'workflow_occurrence', 'attachment_placement', 'storage.repair', 'upload_cleanup',
  'reservation_cleanup', 'replay_cleanup', 'task_timer', 'inbox_push', 'expire_push_subscription', 'record_webhook', 'outgoing_webhook',
])

export function handler(key: string, op: (key: string) => string) {
  return handlers.has(key) ? op(key) : key
}

export function useJobObjects(permission: 'read' | 'update') {
  const subject = useSubject()
  const { i18n } = useLingui()
  return useQuery({
    ...quiet, queryKey: ['crm', 'catalog', subject], staleTime: Infinity,
    queryFn: async ({ signal }) => catalog.parse(await request('records', { method: 'GET' }, signal)),
    select: data => translateCatalog(data, i18n.locale).items.filter(item => !item.serviceOnly && item.actions.includes('read') && item.actions.includes(permission)
      && (permission === 'read' || item.object !== 'User')),
  })
}
