import { useMutation, useQuery } from '@tanstack/react-query'
import { useRef } from 'react'
import { z } from 'zod'
import { request, type RecordProjection, type RecordValues } from '../records'
import { AttachmentControl } from '../ui/AttachmentControl'
import { AttachmentRow } from '../ui/card/CardFiles'
import { frameLabels } from '../ui/card/card-frame-labels'
import type { FieldControl } from '../ui/CrmField'
import { useFieldDraft, useFieldSession } from '../ui/field-edit'
import { Alert } from '../ui/feedback/Feedback'
import { useFieldContent } from '../ui/field-presentation'
import { ShellLoading } from '../ui/shell/ShellLoading'
import type { RecordInputProps } from './RecordInput'
import { quiet, useLabels, useSubject } from './runtime'
import { collectionLimit } from './schema'

const info = z.object({ id: z.guid(), name: z.string() })
const receipt = info.extend({ value: z.record(z.string(), z.json()).optional() })
export function Download({ id, name, dark, onRemove, pending = false }: {
  id: string; name?: string; dark: boolean; onRemove?: () => void; pending?: boolean
}) {
  const { t, i18n, problem } = useLabels(dark)
  const subject = useSubject()
  const path = 'attachments/' + id
  const result = useQuery({ ...quiet, queryKey: ['crm', 'file', subject, id], enabled: !name,
    queryFn: async ({ signal }) => info.parse(await request(path + '/info', { method: 'GET' }, signal)) })
  // An ID alone does not grant download access. Use the upload receipt or
  // a successful metadata lookup for this exact file.
  const filename = name || (result.isSuccess && result.data.id === id ? result.data.name : undefined)
  const download = frameLabels[i18n.locale === 'ru' ? 'ru' : 'en']('downloadFile')
  const resolving = !filename && result.isPending
  return <>
    {resolving && <ShellLoading>{t('loading')}</ShellLoading>}
    <AttachmentRow dark={dark} name={filename || (resolving ? '' : problem(result.error))}
      download={filename ? { label: download, source: '/api/web/' + path } : undefined}
      remove={onRemove && { label: t('remove'), disabled: pending, onClick: onRemove }} />
  </>
}

type Value = RecordValues[string]
function ids(value: Value) {
  return z.guid().array().safeParse(value).data ?? []
}

export function RecordFile(props: RecordInputProps & { control: FieldControl; editable: boolean }) {
  const { field, row, name, mode, onChange, onInvalid, control, dark, csrfToken, editable } = props
  const { t, problem } = useLabels(dark)
  const session = useFieldSession()
  const image = (field.component ?? field.type) === 'image'
  const maxItems = image ? 1 : collectionLimit(field)
  const multiple = maxItems > 1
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
      const receipts = []
      for (const file of files) {
        const query = new URLSearchParams({ object: row.object, field: name, name: file.name })
        // A related node is a new record in the root's graph. Only the root
        // of a private draft can claim a receipt with draftId.
        if (mode !== 'createMember') query.set(mode === 'create' ? 'draftId' : 'recordId', row.id)
        const result = receipt.parse(await request('attachments?' + query, { method: 'POST', body: file, csrfToken }))
        names.current.set(result.id, result.name)
        receipts.push(result)
      }
      if (!image) return [...(multiple ? list : []), ...receipts.map(file => file.id)]
      const imageValue = receipts[0].value
      if (!imageValue || imageValue.id !== receipts[0].id) throw new Error('Invalid image receipt')
      return imageValue
    },
    onMutate: () => onInvalid?.(name, t('uploading')),
    onSuccess: commit,
    onSettled: () => onInvalid?.(name, undefined),
  })
  return <div className="flex flex-wrap items-center gap-1">
    {list.map((id, i) => <Download key={id} id={id} dark={dark} name={names.current.get(id)} pending={upload.isPending}
      onRemove={editable ? () => commit(image ? null : list.filter((_, n) => n !== i)) : undefined} />)}
    {editable && <AttachmentControl {...control} multiple={multiple} maxItems={maxItems} storedCount={list.length}
      value={[]} label={t('upload')} disabled={control.disabled || upload.isPending}
      removeLabel={t('remove')} onValueChange={files => upload.mutate(files)} />}
    {upload.isPending && <ShellLoading>{t('uploading')}</ShellLoading>}
    {upload.isError && <Alert tone="error" dark={dark} title={problem(upload.error)} />}
  </div>
}
