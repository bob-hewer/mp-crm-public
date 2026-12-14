import { useMutation, useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import { IconX } from '@tabler/icons-react'
import { z } from 'zod'
import { request, type RecordProjection, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { AttachmentControl } from '../ui/AttachmentControl'
import type { FieldControl } from '../ui/CrmField'
import { useFieldDraft, useFieldSession } from '../ui/field-edit'
import { Alert } from '../ui/feedback/Feedback'
import { useFieldContent } from '../ui/field-presentation'
import type { RecordInputProps } from './RecordInput'
import { quiet, useLabels } from './runtime'

const info = z.object({ id: z.guid(), name: z.string() })
const receipt = info.extend({ value: z.record(z.string(), z.json()).optional() })
export function Download({ id, name }: { id: string; name?: string }) {
  const path = 'attachments/' + id
  const result = useQuery({ ...quiet, queryKey: ['crm', 'file', id], enabled: !name,
    queryFn: async ({ signal }) => info.parse(await request(path + '/info', { method: 'GET' }, signal)) })
  return <a className="truncate text-sm underline" href={'/api/web/' + path} download>{name ?? result.data?.name ?? id}</a>
}

type Value = RecordValues[string]
function ids(value: Value) {
  return z.guid().array().safeParse(value).data ?? []
}

export function RecordFile(props: RecordInputProps & { control: FieldControl; editable: boolean }) {
  const { field, row, name, mode, onChange, onInvalid, control, dark, csrfToken, editable } = props
  const { t, action, problem } = useLabels(dark)
  const session = useFieldSession()
  const image = field.type === 'image'
  const key = field.attributes[0].key
  const names = useRef(new Map<string, string>())
  const read = (item: RecordProjection): Value => item.values[key] ?? (image ? null : [])
  const [value, change] = useFieldDraft<Value>(() => read(row), next => ({ [key]: next }), read, undefined,
    { field: name, local: mode !== 'saved' ? { row, onChange: next => onChange?.({ [key]: next }) } : undefined })
  const single = z.object({ id: z.guid() }).safeParse(value).data
  const list = single ? [single.id] : ids(value)
  useFieldContent({ filled: !!list.length })
  function commit(next: Value) {
    change(next)
    session?.finish(true)
  }
  const upload = useMutation({
    ...quiet,
    mutationFn: async (files: File[]) => {
      if (image && files.length !== 1) throw new RangeError()
      const receipts = []
      for (const file of files) {
        const query = new URLSearchParams({ object: row.object, field: name, name: file.name,
          [mode === 'create' ? 'draftId' : 'recordId']: row.id })
        const result = receipt.parse(await request('attachments?' + query, { method: 'POST', body: file, csrfToken }))
        names.current.set(result.id, result.name)
        receipts.push(result)
      }
      if (!image) return [...list, ...receipts.map(file => file.id)]
      const imageValue = receipts[0].value
      if (!imageValue || imageValue.id !== receipts[0].id) throw new Error('Invalid image receipt')
      return imageValue
    },
    onMutate: () => onInvalid?.(name, t('uploading')),
    onSuccess: commit,
    onSettled: () => onInvalid?.(name, undefined),
  })
  return <div className="flex flex-wrap items-center gap-1">
    {list.map((id, i) => <div key={id} className="flex min-w-0 items-center gap-1">
      <Download id={id} name={names.current.get(id)} />
      {editable && <ButtonControl label={t('remove')} appearance={action} iconOnly leading={<IconX />}
        disabled={upload.isPending} onClick={() => commit(image ? null : list.filter((_, n) => n !== i))} />}
    </div>)}
    {editable && <AttachmentControl {...control} iconOnly value={[]} label={t('upload')} disabled={upload.isPending}
      removeLabel={t('remove')} onValueChange={files => upload.mutate(files)} />}
    {upload.isPending && <span role="status">{t('uploading')}</span>}
    {upload.isError && <Alert tone="error" dark={dark} title={upload.error instanceof RangeError ? t('single') : problem(upload.error)} />}
  </div>
}
