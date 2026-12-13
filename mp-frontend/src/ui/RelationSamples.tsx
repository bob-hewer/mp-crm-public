import { Field } from '@base-ui/react/field'
import { IconX } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { avatarInitials } from '../record-images'
import { readRelation, readRelationMembers, relationBinding, type RelationBinding } from '../relations'
import { ButtonControl, InputControl } from './ActionControls'
import { EditableRelation, RelationName, type RelationRecord, type RelationValue } from './RelationControl'
import { RelationObjectSelect, type RelationObjects } from './RelationObjects'
import { TiledField, TiledValue, type TileControl } from './TiledField'
import { ControlAvatar } from './ControlAvatar'
import { Modal } from './Modal'
import { defaultAppearance } from './control-appearance'
import type { FieldLabels } from './field-samples'
import avatar from './sample-avatar.svg'

const album = { object: 'Album', id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc' }

function candidates(t: FieldLabels): RelationRecord[] {
  const keys = ['editor', 'producer', 'artist', 'pianist', 'guitarist', 'singer', 'drummer', 'arranger',
    'violinist', 'conductor', 'soundEngineer', 'composer'] as const
  return keys.map((key, index) => {
    const id = 'ce9100b6-47f4-4d37-b6ee-' + String(index + 1).padStart(12, '0')
    const label = t(key)
    const initials = avatarInitials(label)
    return { id, label, canOpen: true, avatar: index % 3 === 2 ? undefined : { initials, src: index === 0 ? avatar : undefined } }
  })
}

function mixedCandidates(t: FieldLabels): RelationRecord[] {
  const people = candidates(t)
  // Two object types may each contain a record with the same ID and title.
  return [
    { id: people[0].id, canOpen: true, object: 'Company', label: t('studio') },
    { id: people[0].id, canOpen: true, object: 'Project', label: t('studio') },
    { id: people[1].id, canOpen: true, object: 'Project', label: t('name') },
    ...people.slice(0, 6).map(record => ({ ...record, object: 'Contact' })),
  ]
}

type SampleProps = { t: FieldLabels; dark: boolean; disabled: boolean; showTypes: boolean }

function CreateSample({ t, dark, initialName, initialObject, polymorphic, onCancel, onCreate }: {
  polymorphic?: RelationObjects
  initialObject?: string
  t: FieldLabels
  dark: boolean
  initialName: string
  onCancel: () => void
  onCreate: (name: string, object?: string) => void
}) {
  const [name, setName] = useState(initialName)
  const [object, setObject] = useState(initialObject ?? '')
  const label = t(polymorphic ? 'short_text' : 'fullName')
  const valid = !!name.trim() && (!polymorphic || !!object)
  const button = { dark, border: defaultAppearance.border, radius: defaultAppearance.radius } as const
  return (
    <form className="flex w-77.5 max-w-full flex-col gap-2" onSubmit={event => {
      event.preventDefault()
      if (valid) onCreate(name.trim(), object || undefined)
    }}>
      {polymorphic && <RelationObjectSelect concrete config={polymorphic} value={object} onChange={setObject}
        appearance={{ ...defaultAppearance, dark }} />}
      <Field.Root>
        <Field.Label className="px-inset-md text-xs text-muted">{label}</Field.Label>
        <InputControl label={label} autoFocus required value={name} onValueChange={setName}
          appearance={{ ...defaultAppearance, dark }} />
      </Field.Root>
      <div className="flex justify-end gap-1.25">
        <ButtonControl label={t('cancel')} appearance={{ ...button, variant: 'ghost', tone: 'content' }} onClick={onCancel} />
        <ButtonControl label={t('create')} appearance={{ ...button, variant: 'solid' }} type="submit" disabled={!valid} />
      </div>
    </form>
  )
}

function SampleControl({ control, records, binding, initialValue, t, allowCreate, onCreate, polymorphic }: {
  binding: RelationBinding
  initialValue: RelationValue | null
  polymorphic?: RelationObjects
  control: TileControl
  records: RelationRecord[]
  t: FieldLabels
  allowCreate: boolean
  onCreate: (record: RelationRecord) => void
}) {
  return (
    <EditableRelation {...control} records={records} initialValue={initialValue}
      binding={binding} fallback={t('recordLabel')} polymorphic={polymorphic}
      recordHref={record => sampleHref(record, allowCreate)}
      labels={{
        search: t('search'), empty: t('empty'), clear: t('clear'), filters: t('filters'),
        create: t('create'), apply: t('apply'), close: t('close'),
      }}
      allowCreate={allowCreate} renderCreate={({ initialName, object, onCancel, onCreated }) => (
        <CreateSample t={t} dark={control.appearance.dark} initialName={initialName} polymorphic={polymorphic}
          initialObject={object} onCancel={onCancel} onCreate={(name, key) => {
            const record = { id: crypto.randomUUID(), label: name, object: key, canOpen: true }
            onCreate(record)
            onCreated(record)
          }} />
      )} />
  )
}

// Keep navigation within the standalone preview, including back and forward.
function sampleHref(record: RelationRecord, performer: boolean) {
  return '#/records/' + (record.object ?? (performer ? 'Artist' : 'User')) + '/' + encodeURIComponent(record.id)
}

function Sample({ t, dark, disabled, showTypes, allowCreate, polymorphic, restricted }: SampleProps & {
  restricted?: boolean
  allowCreate: boolean
  polymorphic?: RelationObjects
}) {
  const [examples] = useState(() => polymorphic ? mixedCandidates(t) : candidates(t))
  const [records, setRecords] = useState(() => restricted ? examples.slice(1) : examples)
  const key = polymorphic ? 'related' : allowCreate ? 'performer' : 'owner'
  const onlyName = restricted && !polymorphic
  const binding = relationBinding(key, {
    relation: polymorphic ? 'parent' : 'one', update: !onlyName,
    targets: onlyName ? undefined : polymorphic?.objects.map(item => item.key) ?? [allowCreate ? 'Artist' : 'User'],
    attributes: [
      { key: key + 'Name', role: 'name' },
      ...onlyName ? [] : [{ key: key + 'Id', role: 'id' }],
      ...polymorphic ? [{ key: key + 'ParentType', role: 'type' }] : [],
    ],
  })
  const first = examples[0]
  const projected = restricted ? readRelation({
    ...album, values: { [key + 'Name']: first.label }, relationAccess: { [key]: { canOpen: false } },
  }, binding, t('recordLabel')) : null
  const initialValue = projected ? { ...projected, avatar: first.avatar } : allowCreate ? null : first
  const [hash, setHash] = useState(location.hash)
  const card = records.find(record => record.canOpen && sampleHref(record, allowCreate) === hash)
  const fieldType = polymorphic ? 'parent' : 'relation'
  const label = t(polymorphic ? 'parent' : allowCreate ? 'performer' : 'relation')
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
      <TiledField fieldType={fieldType} label={showTypes ? fieldType : label} dark={dark} disabled={disabled}
        widthUnits={polymorphic ? 1.5 : 1}>
        {control => <SampleControl {...{ control, records, binding, initialValue, t, allowCreate, polymorphic }}
          onCreate={record => setRecords([record, ...records])} />}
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
            {card.object && <TiledValue label={t('objectType')} fieldType="enum"
              value={polymorphic?.objects.find(item => item.key === card.object)?.label ?? card.object} />}
            <TiledValue label={t('uuid')} fieldType="uuid" value={card.id} />
          </section>
        )}
      </Modal>
    </>
  )
}

export function MixedMembers({ t, appearance, disabled }: TileControl & { t: FieldLabels }) {
  const [closed, open] = candidates(t)
  const avatars = [closed.avatar, open.avatar]
  const members = readRelationMembers({ ...album, values: { people: [
    { name: closed.label, canOpen: false },
    { name: open.label, id: open.id, canOpen: true },
  ] } }, 'people', 'many', t('recordLabel'))
  return (
    <div data-field-view="">
      {members?.map((value, index) => (
        <div key={value.id ?? index} className="flex min-h-control-md items-center gap-gutter-md px-inset-md">
          <RelationName value={{ ...value, avatar: avatars[index] }} appearance={appearance}
            disabled={disabled} recordHref={record => sampleHref(record, false)} />
        </div>
      ))}
    </div>
  )
}

export function RelationSamples({ locale, restricted, ...props }: SampleProps & { locale: string; restricted?: boolean }) {
  const { t } = props
  const polymorphic: RelationObjects = {
    locale, objectLabel: t('objectType'), allLabel: t('allObjects'),
    objects: [
      { key: 'Company', label: t('company'), palette: 'teal' },
      { key: 'Contact', label: t('contact'), palette: 'sky' },
      { key: 'Project', label: t('projectType'), palette: 'violet' },
    ],
  }
  return (
    <>
      <Sample {...props} allowCreate />
      <Sample {...props} allowCreate={false} restricted={restricted} />
      <Sample {...props} allowCreate polymorphic={polymorphic} restricted={restricted} />
    </>
  )
}
