import { hashKey, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useRef, useState } from 'react'
import { recordRow, request, type RecordValues } from '../records'
import { ButtonControl, dialogSecondary, InputControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CrmField } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { Modal } from '../ui/Modal'
import { SwitchControl } from '../ui/ValueControls'
import { usePlanningLabels } from './planning-labels'
import { quiet, schemaQuery, useSubject, type Screen } from './runtime'

type Props = Pick<Screen, 'dark' | 'csrfToken'> & { close: () => void; done: (id: string) => void }

export function NewResourceCategory({ dark, csrfToken, close, done }: Props) {
  const { t, context, problem, primary } = usePlanningLabels(dark)
  const client = useQueryClient()
  const schema = useQuery(schemaQuery(useSubject(), 'ResourceSection', context.locale))
  const fields = schema.data?.fields
  const [name, setName] = useState('')
  const [kind, setKind] = useState('person')
  const [presence, setPresence] = useState(false)
  const [limit, setLimit] = useState('')
  const valid = !limit || /^\d+$/.test(limit) && Number(limit) >= 1 && Number(limit) <= 1_000_000
  const key = useRef<{ hash: string; id: string }>(undefined)
  const save = useMutation({
    ...quiet,
    mutationFn: async () => {
      const values: RecordValues = { name: name.trim(), kind }
      if (kind === 'person' && fields?.requiresPresence?.create) values.requiresPresence = presence
      if (limit && fields?.wipLimit?.create) values.wipLimit = Number(limit)
      const hash = hashKey([values])
      if (key.current?.hash !== hash) key.current = { hash, id: crypto.randomUUID() }
      return recordRow.parse(await request('records/ResourceSection', {
        method: 'POST', csrfToken, idempotencyKey: key.current.id, body: { values },
      }))
    },
    onSuccess: async row => {
      await client.invalidateQueries({ queryKey: ['crm', 'planning', 'sections'] })
      done(row.id)
    },
  })
  const error = schema.error ?? save.error
  return <Modal title={t('newCategory')} open onClose={() => { if (!save.isPending) close() }}>
    <div className="grid w-md max-w-full gap-3 p-4" inert={save.isPending}>
      <h2 className="font-semibold">{t('newCategory')}</h2>
      <CrmField label={t('name')} fieldType="short_text" widthUnits="full" dark={dark} required>
        {control => <InputControl {...control} value={name} onValueChange={setName} />}
      </CrmField>
      <CrmField label={t('kind')} fieldType="enum" widthUnits="full" dark={dark} required>
        {control => <SelectControl {...control} items={['person', 'place', 'equipment']} value={kind} emptyLabel={t('kind')}
          itemLabels={{ person: t('categoryPeople'), place: t('categoryPlaces'), equipment: t('equipment') }}
          onValueChange={key => { if (key) setKind(key) }} />}
      </CrmField>
      {kind === 'person' && fields?.requiresPresence?.create &&
        <CrmField label={t('presenceRequired')} fieldType="boolean" widthUnits="full" dark={dark}>
          {control => <SwitchControl {...control} checked={presence} onCheckedChange={setPresence} />}
        </CrmField>}
      {fields?.wipLimit?.create && <CrmField label={t('categoryWipLimit')} fieldType="integer" widthUnits="full" dark={dark}
        issue={!valid ? t('categoryLimitError') : undefined}>
        {control => <InputControl {...control} inputMode="numeric" value={limit} onValueChange={setLimit} />}
      </CrmField>}
      {fields?.wipLimit?.create && <p className="text-sm text-muted">{t('categoryLimitHint')}</p>}
      {!!error && <Alert dark={dark} title={problem(error)} tone="error" />}
      <div className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        <ButtonControl label={t('createCategory')} appearance={primary} onClick={() => save.mutate()}
          disabled={!fields?.name?.create || !fields.kind?.create || !name.trim() || !valid || save.isPending} />
      </div>
    </div>
  </Modal>
}
