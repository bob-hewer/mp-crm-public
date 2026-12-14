import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import { z } from 'zod'
import { request, type RecordValues } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Choice } from './BuilderFields'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { RecordInput } from './RecordInput'
import { label, type CatalogItem } from './schema'
import { useLabels, type Screen } from './runtime'

export function Bulk({ schema, dark, item, csrfToken, criteria, refresh }: Screen & {
  item: CatalogItem; criteria: object; refresh: () => void
}) {
  const { t, input, action, problem, primary } = useLabels(dark)
  const [field, pick] = useState<string>()
  const [values, edit] = useState<RecordValues>({})
  const [invalid, setInvalid] = useState(false)
  const editable = Object.keys(schema.fields).filter(key => schema.fields[key].update &&
    !schema.fields[key].relation && !['attachments', 'image'].includes(schema.fields[key].type))
  const path = 'records/' + schema.object
  const select = useMutation({
    mutationFn: async () => z.object({ count: z.int(), token: z.guid() }).parse(
      await request(path + '/selections', { method: 'POST', body: criteria, csrfToken })),
  })
  const apply = useMutation({
    mutationFn: async () => request(path + '/bulk', {
      method: 'POST', csrfToken, idempotencyKey: crypto.randomUUID(),
      body: { mode: 'atomic', action: 'update', token: select.data?.token, values },
    }),
    onSuccess() { select.reset(); refresh() },
  })
  if (!item.actions.includes('update') || !editable.length) return null
  return <>
    <ButtonControl label={t('bulk')} appearance={action} disabled={select.isPending}
      onClick={() => { pick(undefined); edit({}); setInvalid(false); apply.reset(); select.mutate() }} />
    <Modal open={!!select.data || select.isError} onClose={() => select.reset()} title={t('bulk')}>
      <div className="grid w-96 max-w-full gap-3 p-3">
        {select.data && <>
          <h2 className="font-semibold">{t('selected')} · {select.data.count}</h2>
          {select.data.count > 200 ? <Alert tone="warning" dark={dark} title={t('tooMany')} /> :
            <><Choice dark={dark} label={t('field')} items={editable} display={key => label(key, schema.fields[key])}
              value={field ?? ''} change={key => { pick(key); edit({}); setInvalid(false) }} />
            {field && <RecordInput key={field} name={field} field={schema.fields[field]} mode="admin" dark={dark}
              csrfToken={csrfToken} row={{ object: schema.object, id: '', values }} onChange={edit} onInvalid={(_, v) => setInvalid(!!v)} />}
            <ButtonControl label={t('confirm')} appearance={{ ...primary, size: 'md' }}
              disabled={!select.data.count || invalid || !Object.keys(values).length || apply.isPending} onClick={() => apply.mutate()} /></>}
        </>}
        {(select.isError || apply.isError) && <Alert tone="error" dark={dark} title={problem(select.error ?? apply.error)} />}
        <ButtonControl label={t('cancel')} appearance={input} disabled={apply.isPending} onClick={() => select.reset()} />
      </div>
    </Modal>
  </>
}
