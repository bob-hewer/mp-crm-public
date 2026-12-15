import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { RecordRequestError, request } from '../records'
import type { FieldControl } from '../ui/CrmField'
import { optionKey, optionLabel } from '../ui/catalog-model'
import { Alert } from '../ui/feedback/Feedback'
import { useInputLabels } from './input-labels'
import type { RecordInputProps } from './RecordInput'
import { RecordScalar } from './RecordScalar'
import { quiet, useSubject } from './runtime'
import type { FieldInfo, Schema } from './schema'

const key = z.string().regex(optionKey)
const created = z.object({
  key, catalogId: z.guid(), revision: z.string().min(1),
  options: z.array(z.union([key, z.object({
    key, label: z.string(), active: z.boolean().optional(), color: z.string().optional(), icon: z.string().optional(),
    labels: z.object({ ru: z.string().optional(), en: z.string().optional() }).optional(),
    id: z.string().optional(), order: z.int().optional(), description: z.string().optional(),
  })])).max(1000),
})

function catalogOf(field: FieldInfo) {
  const source = field.settings?.optionSource
  if (source && typeof source === 'object' && !Array.isArray(source) && source.kind === 'catalog' &&
    typeof source.catalogId === 'string') return source.catalogId
}

export function writableCatalog({ mode, revision, publishing, field, row, name, allowAdd }: RecordInputProps) {
  // Only cards have a real record or server draft. The quick task dialog
  // passes publishing too, unlike the administrative previews and bulk forms.
  if (mode !== 'saved' && !(mode === 'create' && revision !== undefined) && !(mode === 'admin' && publishing)) return
  if (!row.id || row.ruleStates?.[name]?.optionKeys || allowAdd === false || field.settings?.allowCustomOptions !== true) return
  return catalogOf(field)
}

export function RecordInputOptions(props: RecordInputProps & { control: FieldControl; catalogId: string }) {
  const { field, row, name, catalogId, publishing, mode, revision, csrfToken, dark } = props
  const { locale, t } = useInputLabels()
  const client = useQueryClient()
  const subject = useSubject()
  const [accepted, setAccepted] = useState<{ previous: unknown; result: z.infer<typeof created> }>()
  const schemas = { queryKey: ['crm', 'schema', subject] }
  const create = useMutation({
    ...quiet, scope: { id: catalogId },
    onMutate: () => publishing?.(true),
    onSettled: () => publishing?.(false),
    mutationFn: async ({ label }: { label: string; select: (key: string) => void }) => {
      const body = { object: row.object, id: row.id, draftRevision: mode === 'saved' ? undefined : revision, field: name, label, locale }
      const base = client.getQueryData<Schema>([...schemas.queryKey, row.object])?.revision
      const result = created.parse(await request('options', { method: 'POST', csrfToken, body }))
      if (result.catalogId !== catalogId || !result.options.some(item => typeof item === 'string'
        ? item === result.key : item.key === result.key && item.active !== false)) throw new RecordRequestError(409)
      return { result, base }
    },
    // This callback belongs to the mutation, not its observer. A live resync
    // can unmount the field while its parent draft or write queue survives.
    onSuccess({ result, base }, { select }) {
      select(result.key)
      setAccepted({ previous: field.settings?.options, result })
      client.setQueriesData<Schema>(schemas, schema => {
        if (!schema || base && schema.revision !== base) return
        const fields = { ...schema.fields }
        let changed = false
        for (const [key, consumer] of Object.entries(fields)) {
          if (catalogOf(consumer) !== catalogId) continue
          fields[key] = { ...consumer, settings: { ...consumer.settings, options: result.options } }
          changed = true
        }
        if (changed) return { ...schema, fields, revision: result.revision }
      })
      void client.invalidateQueries({ queryKey: ['crm', 'builder'], refetchType: 'none' })
    },
  })
  // Some forms retain their original field projection until they close.
  const latest = accepted && accepted.previous === field.settings?.options && accepted.result.catalogId === catalogId
    ? accepted.result.options.map(item => typeof item === 'string' ? item : { ...item, label: optionLabel(item, locale) }) : undefined
  return <>
    <RecordScalar {...props} field={latest ? { ...field, settings: { ...field.settings, options: latest } } : field}
      control={{ ...props.control, disabled: props.control.disabled || create.isPending }}
      onCreateOption={(label, select) => create.mutate({ label, select })} />
    {create.isPending && <span role="status">{t('loading')}</span>}
    {create.isError && <Alert tone="error" dark={dark} title={t('createOptionError')}
      dismiss={{ label: t('close'), onClick: create.reset }} />}
  </>
}
