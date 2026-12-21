import { IconPlus } from '@tabler/icons-react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { request } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { reservedFieldKey } from './builder-model'
import { quiet, useSubject } from './runtime'
import { objectKey, recordSchema, scheduleKey, type Schema } from './schema'
import { Entry, Toggle, useObjectFields, useWorkflowLabels } from './WorkflowFields'
import { workflowKey } from './workflow-model'

const schema = recordSchema.pick({ revision: true, fields: true }).extend({ add: z.boolean() })
const types = ['short_text', 'long_text', 'integer', 'decimal', 'boolean', 'date', 'datetime', 'duration']
const path = 'admin/workflow-fields'

export function serviceFieldsQuery(subject: string | undefined, object: string) {
  return {
    ...quiet, queryKey: ['crm', 'workflow-fields', subject, object], enabled: objectKey.safeParse(object).success,
    queryFn: async ({ signal }: { signal: AbortSignal }) => schema.parse(
      await request(path + '?object=' + object, { method: 'GET' }, signal)),
  }
}

// Keep filter builders and all ordinary card caches on the public schema.
export function stepSchema(base?: Schema, service?: z.infer<typeof schema>) {
  if (!base) return
  const composite = scheduleKey(base)
  if (!service && !composite) return base
  // A read step needs keys the API can return and later steps can bind.
  const fields = { ...base.fields }
  if (composite) delete fields[composite]
  return { ...base, fields: { ...fields, ...service?.fields } }
}

export function useWorkflowFields(object: string) {
  const base = useObjectFields(object)
  const service = useQuery(serviceFieldsQuery(useSubject(), object))
  return {
    data: stepSchema(base.data, service.data), base: base.data, error: base.error ?? service.error,
    revision: service.data?.add ? service.data.revision : undefined,
  }
}

export function WorkflowServiceField({ dark, object, csrfToken, revision, created }: {
  dark: boolean; object: string; csrfToken: string; revision: string; created: (key: string) => void
}) {
  const { w, action, primary, t, i18n, problem } = useWorkflowLabels(dark)
  const client = useQueryClient()
  const subject = useSubject()
  const [open, show] = useState(false)
  const [caption, rename] = useState('')
  const [key, name] = useState('')
  const [type, select] = useState(types[0])
  const [publishExternal, publish] = useState(false)
  const valid = !key || workflowKey.safeParse(key).success && key !== 'description' && !reservedFieldKey(key)
  function reset() {
    show(false)
    name('')
    rename('')
    select(types[0])
    publish(false)
  }
  const create = useMutation({
    ...quiet,
    mutationFn: async () => {
      const id = key || 'field' + crypto.randomUUID().replaceAll('-', '')
      await request(path, { method: 'POST', csrfToken, body: { object, revision, key: id, type, publishExternal, label: caption.trim() || undefined } })
      await Promise.all([
        client.invalidateQueries({ queryKey: serviceFieldsQuery(subject, object).queryKey }),
        client.invalidateQueries({ queryKey: ['crm', 'schema', subject, object] }),
      ])
      return id
    },
    onError: () => void client.invalidateQueries({ queryKey: serviceFieldsQuery(subject, object).queryKey }),
  })
  if (!open) return <ButtonControl label={w('update.newServiceField')} appearance={action}
    leading={<IconPlus />} onClick={() => { create.reset(); show(true) }} />
  return <fieldset className="col-span-full! grid gap-2 rounded-md border border-divider p-2!" disabled={create.isPending}>
    <Entry dark={dark} label={w('caption')} value={caption} required={!key} change={rename} maxLength={120} />
    <details>
      <summary className="cursor-pointer text-sm text-muted">{w('technical')}</summary>
      <Entry dark={dark} label={w('update.serviceKey')} value={key} placeholder={w('automatic')} change={name} maxLength={63}
        issue={reservedFieldKey(key) ? i18n._('builder.reservedField') : !valid ? w('keyRules') : undefined} />
    </details>
    <Choice dark={dark} label={w('inputComponent')} items={types} display={key => i18n._('builder.' + key)}
      value={type} change={select} />
    <Toggle dark={dark} label={w('update.publishExternal')} value={publishExternal} change={publish} />
    {create.error && <Alert dark={dark} tone="error" title={problem(create.error)} />}
    <div className="flex flex-wrap gap-2">
      <ButtonControl label={w('update.createServiceField')} appearance={primary} disabled={!valid || !key && !caption.trim() || create.isPending}
        onClick={() => create.mutate(undefined, { onSuccess: key => { created(key); reset() } })} />
      <ButtonControl label={t('cancel')} appearance={action} onClick={reset} />
    </div>
  </fieldset>
}
