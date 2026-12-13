import { Field } from '@base-ui/react/field'
import { IconX } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { ButtonControl, InputControl } from './ActionControls'
import { EditableRelation, type RelationRecord } from './RelationControl'
import { TiledField, TiledValue, type TileControl } from './TiledField'
import { ControlAvatar } from './ControlAvatar'
import { Modal } from './Modal'
import { defaultAppearance } from './control-appearance'
import type { FieldLabels } from './field-samples'
import avatar from './sample-avatar.svg'

function candidates(t: FieldLabels): RelationRecord[] {
  const keys = ['editor', 'producer', 'artist', 'pianist', 'guitarist', 'singer', 'drummer', 'arranger',
    'violinist', 'conductor', 'soundEngineer', 'composer'] as const
  return keys.map((key, index) => {
    const id = 'ce9100b6-47f4-4d37-b6ee-' + String(index + 1).padStart(12, '0')
    const label = t(key)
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

function SampleControl({ control, records, t, allowCreate, onCreate }: {
  control: TileControl
  records: RelationRecord[]
  t: FieldLabels
  allowCreate: boolean
  onCreate: (record: RelationRecord) => void
}) {
  return (
    <EditableRelation {...control} records={records} initialValue={allowCreate ? null : records[0]}
      attribute={allowCreate ? 'performerId' : 'ownerId'}
      recordHref={record => sampleHref(record, allowCreate)}
      labels={{
        search: t('search'), empty: t('empty'), clear: t('clear'), filters: t('filters'),
        create: t('create'), apply: t('apply'), close: t('close'),
      }}
      allowCreate={allowCreate} renderCreate={({ initialName, onCancel, onCreated }) => (
        <CreateSample t={t} dark={control.appearance.dark} initialName={initialName} onCancel={onCancel} onCreate={name => {
          const record = { id: crypto.randomUUID(), label: name }
          onCreate(record)
          onCreated(record)
        }} />
      )} />
  )
}

// Keep navigation within the standalone preview, including back and forward.
function sampleHref(record: RelationRecord, performer: boolean) {
  return '#/records/' + (performer ? 'Artist' : 'User') + '/' + encodeURIComponent(record.id)
}

function Sample({ t, dark, disabled, showTypes, allowCreate }: SampleProps & { allowCreate: boolean }) {
  const [records, setRecords] = useState(() => candidates(t))
  const [hash, setHash] = useState(location.hash)
  const card = records.find(record => sampleHref(record, allowCreate) === hash)
  const label = t(allowCreate ? 'performer' : 'relation')
  useEffect(() => {
    const navigate = () => setHash(location.hash)
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [])

  function close() {
    history.replaceState(history.state, '', location.pathname + location.search)
    setHash('')
  }

  return (
    <>
      <TiledField fieldType="relation" label={showTypes ? 'relation' : label} dark={dark} disabled={disabled}>
        {control => <SampleControl {...{ control, records, t, allowCreate }} onCreate={record => setRecords([record, ...records])} />}
      </TiledField>
      <Modal open={!!card} title={card?.label ?? label} onClose={close}>
        {card && (
          <section className="w-82 max-w-full">
            <div className="flex items-center gap-2 border-b-rule border-divider p-1.25">
              {card.avatar && <ControlAvatar avatar={card.avatar} className="size-control-lg text-accent" />}
              <h3 className="flex-1 truncate font-semibold">{card.label}</h3>
              <ButtonControl label={t('close')} iconOnly leading={<IconX />} onClick={close}
                appearance={{ dark, variant: 'ghost', tone: 'content', radius: defaultAppearance.radius, border: defaultAppearance.border }} />
            </div>
            <TiledValue label={t('uuid')} fieldType="uuid" value={card.id} />
          </section>
        )}
      </Modal>
    </>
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
