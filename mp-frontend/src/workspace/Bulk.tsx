import { useMutation } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { z } from 'zod'
import { request, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { FieldSet } from '../ui/field-presentation'
import { Choice } from './BuilderFields'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { RecordInput } from './RecordInput'
import { label, type CatalogItem } from './schema'
import { useLabels, type Screen } from './runtime'

export function useBulk({ schema, dark, item, csrfToken, criteria, refresh, selected, onDone }: Screen & {
  item: CatalogItem; criteria: object; refresh: () => void; selected?: Map<string, number>; onDone: () => void
}) {
  const { t, problem, primary } = useLabels(dark)
  const [field, pick] = useState<string>()
  const [values, edit] = useState<RecordValues>({})
  const [invalid, setInvalid] = useState(false)
  const editable = Object.keys(schema.fields).filter(key => schema.fields[key].update && !schema.fields[key].componentOnly &&
    !schema.fields[key].relation && !['attachments', 'image'].includes(schema.fields[key].type))
  const idempotency = useRef<string | undefined>(undefined)
  const path = 'records/' + schema.object
  const select = useMutation({
    mutationFn: async () => {
      if (selected) return { count: selected.size, scope: { items: Array.from(selected, ([id, version]) => ({ id, version })) } }
      const { count, token } = z.object({ count: z.int(), token: z.guid() }).parse(
        await request(path + '/selections', { method: 'POST', body: criteria, csrfToken }))
      return { count, scope: { token } }
    },
  })
  const apply = useMutation({
    mutationFn: async () => request(path + '/bulk', {
      method: 'POST', csrfToken, idempotencyKey: idempotency.current ??= crypto.randomUUID(),
      body: { mode: 'atomic', action: 'update', ...select.data!.scope, values },
    }),
    onSuccess() { select.reset(); onDone(); refresh() },
  })
  if (!item.actions.includes('update') || !editable.length || schema.object === 'User') return
  function change(values: RecordValues) {
    if (apply.isPending) return
    idempotency.current = undefined
    edit(values)
    apply.reset()
  }
  const command = {
    id: 'bulk', label: t('bulk'), disabled: select.isPending || apply.isPending || selected?.size === 0,
    onClick: () => { pick(undefined); change({}); setInvalid(false); select.mutate() },
  }
  const dialog = <Modal open={!select.isIdle} onClose={() => { if (!apply.isPending) select.reset() }} title={t('bulk')}>
    <FieldSet usage="admin">
      <div className="grid w-96 max-w-full gap-3 p-3">
        {select.isPending && <ShellLoading>{t('loading')}</ShellLoading>}
        {select.data && <>
          <h2 className="font-semibold">{t('selected')} · {select.data.count}</h2>
          {select.data.count > 200 ? <Alert tone="warning" dark={dark} title={t('tooMany')} /> :
            <><Choice dark={dark} label={t('field')} items={editable} display={key => label(key, schema.fields[key])}
              value={field ?? ''} disabled={apply.isPending} change={key => { pick(key); change({}); setInvalid(false) }} />
            {field && editable.includes(field) && <fieldset disabled={apply.isPending} inert={apply.isPending} className="min-w-0">
              <RecordInput key={field} name={field} field={schema.fields[field]} mode="admin" dark={dark}
                csrfToken={csrfToken} row={{ object: schema.object, id: '', values }} onChange={change} onInvalid={(_, v) => setInvalid(!!v)} />
            </fieldset>}
            <ButtonControl label={t('confirm')} appearance={{ ...primary, size: 'md' }}
              disabled={!field || !editable.includes(field) || !select.data.count || invalid || !Object.keys(values).length || apply.isPending} onClick={() => apply.mutate()} /></>}
        </>}
        {(select.isError || apply.isError) && <Alert tone="error" dark={dark} title={problem(select.error ?? apply.error)} />}
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} disabled={apply.isPending} onClick={() => select.reset()} />
      </div>
    </FieldSet>
  </Modal>
  return { command, dialog }
}
