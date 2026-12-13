import { Field } from '@base-ui/react/field'
import { useState } from 'react'
import { ButtonControl, InputControl } from './ActionControls'
import { RelationControl, type RelationRecord } from './RelationControl'
import { TiledField } from './TiledField'
import { defaultAppearance } from './control-appearance'
import type { FieldLabels } from './field-samples'
import avatar from './sample-avatar.svg'

function candidates(t: FieldLabels): RelationRecord[] {
  const keys = ['editor', 'producer', 'artist', 'pianist', 'guitarist', 'singer', 'drummer', 'arranger',
    'violinist', 'conductor', 'soundEngineer', 'composer'] as const
  return keys.map((id, index) => {
    const label = t(id)
    const initials = label.split(' ').map(word => word[0]).join('')
    return { id, label, avatar: index % 3 === 2 ? undefined : { initials, src: index === 0 ? avatar : undefined } }
  })
}

type SampleProps = { t: FieldLabels; dark: boolean; disabled: boolean; showTypes: boolean }

function CreateSample({ t, dark, initialName, onCancel, onCreate }: {
  t: FieldLabels
  dark: boolean
  initialName: string
  onCancel: () => void
  onCreate: (name: string) => void
}) {
  const [name, setName] = useState(initialName)
  const button = { dark, border: defaultAppearance.border, radius: defaultAppearance.radius } as const
  return (
    <form className="flex w-77.5 max-w-full flex-col gap-2" onSubmit={event => {
      event.preventDefault()
      if (name.trim()) onCreate(name.trim())
    }}>
      <Field.Root>
        <Field.Label className="px-inset-md text-xs text-muted">{t('fullName')}</Field.Label>
        <InputControl label={t('fullName')} autoFocus required value={name} onValueChange={setName}
          appearance={{ ...defaultAppearance, dark }} />
      </Field.Root>
      <div className="flex justify-end gap-1.25">
        <ButtonControl label={t('cancel')} appearance={{ ...button, variant: 'ghost', tone: 'content' }} onClick={onCancel} />
        <ButtonControl label={t('create')} appearance={{ ...button, variant: 'solid' }} type="submit" disabled={!name.trim()} />
      </div>
    </form>
  )
}

function Sample({ t, dark, disabled, showTypes, allowCreate }: SampleProps & { allowCreate: boolean }) {
  const [records, setRecords] = useState(() => candidates(t))
  const [value, setValue] = useState<RelationRecord | null>(allowCreate ? null : records[0])
  const label = t(allowCreate ? 'performer' : 'relation')
  return (
    <TiledField fieldType="relation" label={showTypes ? 'relation' : label} dark={dark} disabled={disabled}>
      {control => (
        <RelationControl {...control} records={records} value={value} onValueChange={setValue}
          labels={{
            search: t('search'), empty: t('empty'), clear: t('clear'), filters: t('filters'),
            create: t('create'), apply: t('apply'), close: t('close'),
          }}
          allowCreate={allowCreate} renderCreate={({ initialName, onCancel, onCreated }) => (
            <CreateSample t={t} dark={dark} initialName={initialName} onCancel={onCancel} onCreate={name => {
              const record = { id: crypto.randomUUID(), label: name }
              setRecords([record, ...records])
              onCreated(record)
            }} />
          )} />
      )}
    </TiledField>
  )
}

export function RelationSamples(props: SampleProps) {
  return (
    <>
      <Sample {...props} allowCreate />
      <Sample {...props} allowCreate={false} />
    </>
  )
}
