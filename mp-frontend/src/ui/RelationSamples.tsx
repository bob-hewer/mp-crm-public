import { RowActionMenu } from './ActionMenu'
import { IconUnlink, IconX } from '@tabler/icons-react'
import { useEffect, useState } from 'react'
import { avatarInitials } from '../record-images'
import { readRelation, readRelationMembers, relationBinding } from '../relations'
import { ButtonControl, InputControl } from './ActionControls'
import {
  EditableRelation, EditableRelationCollection, RelationCollection, RelationTableActions, RelationTableCount, type RelationRecord, type RelationValue,
} from './RelationControl'
import { CardSection } from './card/CardSection'
import { RecordTable } from './records/RecordTable'
import { RelationObjectSelect, type RelationObjects } from './RelationObjects'
import type { CreateForm } from './RelationPicker'
import { textClasses } from './typography'
import { CrmField, CrmValue, type FieldControl } from './CrmField'
import { ControlAvatar } from './ControlAvatar'
import { Modal } from './Modal'
import { defaultAppearance } from './control-appearance'
import { FieldLayoutGroup, FieldSet, useFieldPresentation } from './field-presentation'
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
type Presentation = 'link' | 'tag' | 'rows' | 'tags'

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
  const button = { ...defaultAppearance, dark }
  return (
    <form className="flex w-77.5 max-w-full flex-col gap-2" onSubmit={event => {
      event.preventDefault()
      if (valid) onCreate(name.trim(), object || undefined)
    }}>
      {polymorphic && <CrmField standalone dark={dark} label={polymorphic.objectLabel} fieldType="enum" widthUnits="full">
        {control => <RelationObjectSelect concrete config={polymorphic} value={object} onChange={setObject}
          appearance={control.appearance} />}
      </CrmField>}
      <CrmField standalone dark={dark} label={label} required fieldType="short_text" widthUnits="full">
        {control => <InputControl {...control} autoFocus value={name} onValueChange={setName}
          clear={{ label: t('clear'), onClear: () => setName('') }} />}
      </CrmField>
      <div className="flex justify-end gap-1.25">
        <ButtonControl label={t('cancel')} appearance={{ ...button, variant: 'ghost', tone: 'content' }} onClick={onCancel} />
        <ButtonControl label={t('create')} appearance={{ ...button, variant: 'solid' }} type="submit" disabled={!valid} />
      </div>
    </form>
  )
}

// Keep navigation within the standalone preview, including back and forward.
const palettes = { Artist: 'rose', User: 'sky' } as const
type Target = keyof typeof palettes

function sampleHref(record: RelationRecord, target?: Target) {
  return '#/records/' + (record.object ?? target) + '/' + encodeURIComponent(record.id)
}

type SampleOptions = {
  t: FieldLabels
  records: RelationRecord[]
  onCreate?: (record: RelationRecord) => void
  target?: Target
  polymorphic?: RelationObjects
  restricted?: boolean
  presentation: Presentation
}

function ManySample({ initial, control, options, presentation }: {
  initial: RelationValue[]
  control: FieldControl
  options: SampleOptions
  presentation: 'rows' | 'tags'
}) {
  return <EditableRelationCollection {...control} {...sampleOptions(options, control.appearance.dark)}
    field={options.polymorphic ? 'connections' : 'people'} target={options.target}
    moveLabels={{ up: options.t('moveMemberUp'), down: options.t('moveMemberDown') }}
    initialValues={initial} fallback={options.t('recordLabel')} presentation={presentation}
    placeholder={options.t('addRelationHint')} removeLabel={options.t('remove')} />
}

function sampleOptions({ records, target, onCreate, t, polymorphic }: SampleOptions, dark: boolean) {
  return {
    records, polymorphic, allowCreate: !!onCreate,
    palette: target && palettes[target],
    recordHref: (record: RelationRecord) => sampleHref(record, target),
    labels: {
      search: t('search'), empty: t('empty'), clear: t('clear'), filters: t('filters'),
      create: t('create'), apply: t('apply'), close: t('close'),
    },
    renderCreate: ({ initialName, object, onCancel, onCreated }: Parameters<CreateForm>[0]) => (
      <CreateSample t={t} dark={dark} initialName={initialName} polymorphic={polymorphic}
        initialObject={object} onCancel={onCancel} onCreate={(name, key) => {
          const record = { id: crypto.randomUUID(), label: name, object: key, canOpen: true }
          onCreate?.(record)
          onCreated(record)
        }} />
    ),
  }
}

function Sample(props: SampleProps & SampleOptions) {
  const { t, dark, disabled, showTypes, target, polymorphic, restricted, presentation } = props
  const many = presentation === 'rows' || presentation === 'tags'
  const fieldType = many ? polymorphic ? 'parent_many' : 'relation_many' : polymorphic ? 'parent' : 'relation'
  const label = t(target === 'Artist' ? 'performer' : fieldType)
  const [examples] = useState(() => polymorphic ? mixedCandidates(t) : candidates(t))
  const first = examples[0]
  const key = polymorphic ? 'related' : target === 'Artist' ? 'performer' : 'owner'
  const onlyName = restricted && !polymorphic
  const binding = relationBinding(key, {
    relation: polymorphic ? 'parent' : 'one', update: !onlyName,
    targets: onlyName ? undefined : target ? [target] : polymorphic?.objects.map(item => item.key),
    attributes: [
      { key: key + 'Name', role: 'name' },
      ...onlyName ? [] : [{ key: key + 'Id', role: 'id' }],
      ...polymorphic ? [{ key: key + 'ParentType', role: 'type' }] : [],
    ],
  })
  const projected = restricted ? readRelation({
    ...album, values: { [key + 'Name']: first.label }, relationAccess: { [key]: { canOpen: false } },
  }, binding, t('recordLabel')) : null
  const single = projected ? { ...projected, avatar: first.avatar }
    : target === 'Artist' || (polymorphic && presentation === 'link') ? null : first

  function initialMembers() {
    if (!restricted) {
      if (polymorphic) return [first, examples[2], examples[3]]
      return presentation === 'tags' ? [first] : examples.slice(0, 2)
    }
    const second = examples[1]
    const members = readRelationMembers({ ...album, values: { people: [
      { name: first.label, canOpen: false },
      { name: second.label, id: second.id, parentType: second.object ?? null, canOpen: true },
    ] } }, 'people', polymorphic ? 'parents' : 'many', t('recordLabel'))!
    return members.map((value, index) => ({ ...value, avatar: examples[index].avatar }))
  }

  return (
    <CrmField fieldType={fieldType} label={showTypes ? fieldType : label} dark={dark} disabled={disabled}
      widthUnits={polymorphic ? 1.5 : 1}>
      {control => many
        ? <ManySample control={control} initial={initialMembers()} options={props} presentation={presentation} />
        : <EditableRelation {...control} {...sampleOptions(props, dark)} presentation={presentation}
            binding={binding} initialValue={single} fallback={t('recordLabel')} />}
    </CrmField>
  )
}

function TableSample({ t, dark, disabled, records, onCreate }: SampleProps & {
  records: RelationRecord[]; onCreate: (record: RelationRecord) => void
}) {
  const [values, change] = useState<RelationValue[]>(() => records.slice(0, 2))
  const [open, toggle] = useState(true)
  const [creating, create] = useState(false)
  const [expanded, expand] = useState(false)
  const options = sampleOptions({ t, records, target: 'Artist', onCreate, presentation: 'rows' }, dark)
  const action = { ...defaultAppearance, dark, variant: 'ghost', size: 'sm', tone: 'content' } as const
  const title = t('relation_many')
  return <div data-presentation="table" className="rounded-lg bg-surface">
    <CrmField fieldType="relation_many" label={title} hideLabel widthUnits="full" dark={dark} disabled={disabled}>
      {control => <RelationCollection {...control} {...options} presentation="rows" values={values} onValuesChange={change}
        removeLabel={t('remove')} renderTable={({ pick, remove }) => {
          const actions = pick && <RelationTableActions appearance={action} expanded={expanded} pick={pick} attachLabel={t('attachRelation')}
            createLabel={t('create')} moreLabel={t('relationActions')}
            create={{ open: () => create(true), pending: false }} />
          const table = <RecordTable data={values} rowId={record => record.id ?? record.label} label={title} emptyLabel={t('empty')}
            columns={[{ accessorKey: 'label', header: t('fullName') }]}
            rowActions={remove ? { label: t('relationActions'), floating: true, render: record => record.id && (
              <RowActionMenu label={t('relationActions') + ' · ' + record.label} items={[
                { id: 'unlink', label: t('unlink'), icon: <IconUnlink />, onClick: () => remove(record) },
              ]} />
            ) } : undefined} />
          if (expanded) return <Modal open onClose={() => expand(false)} title={title}>
            <div className="w-[94vw]">
              <div className="flex items-center gap-1">
                <strong>{title}</strong><span className="me-auto text-sm text-muted">{values.length}</span>
                {actions}
                <ButtonControl appearance={action} label={t('close')} iconOnly leading={<IconX />} onClick={() => expand(false)} />
              </div>
              {table}
            </div>
          </Modal>
          return <CardSection dark={dark} disclosure={{ open, change: toggle }} title={title} actions={actions}
            count={<RelationTableCount count={values.length} dark={dark} expandLabel={t('expandRelation') + ' ' + title}
              onExpand={() => expand(true)} />}>
            {table}
          </CardSection>
        }} />}
    </CrmField>
    <Modal open={creating} title={t('create')} onClose={() => create(false)}>
      {options.renderCreate({ initialName: '', onCancel: () => create(false), onCreated(record) {
        change(previous => [...previous, record])
        create(false)
      } })}
    </Modal>
  </div>
}

export function RelationSamples({ locale, restricted, table, mode = 'all', ...props }: SampleProps & {
  locale: string
  restricted?: boolean
  table?: boolean
  mode?: 'all' | 'single' | 'basic'
}) {
  const { t, dark } = props
  const { linear } = useFieldPresentation()
  const presentations: Presentation[] = linear ? ['link', 'tag', 'tags'] : ['link', 'tag', 'rows', 'tags']
  const headings = { link: 'relations', tag: 'relationTags', rows: 'relationRows', tags: 'multipleTags' } as const
  const polymorphic: RelationObjects = {
    locale, objectLabel: t('objectType'), allLabel: t('allObjects'),
    objects: [
      { key: 'Company', label: t('company'), palette: 'teal' },
      { key: 'Contact', label: t('contact'), palette: 'sky' },
      { key: 'Project', label: t('projectType'), palette: 'violet' },
    ],
  }
  const [people] = useState(() => candidates(t))
  const [owners] = useState(() => restricted ? people.slice(1) : people)
  const [artists, setArtists] = useState(people)
  const [mixed, setMixed] = useState(() => mixedCandidates(t).slice(restricted ? 1 : 0))
  const [hash, setHash] = useState(location.hash)
  const card = artists.find(item => sampleHref(item, 'Artist') === hash)
    ?? [...owners, ...mixed].find(item => sampleHref(item, 'User') === hash)
  useEffect(() => {
    const navigate = () => setHash(location.hash)
    window.addEventListener('hashchange', navigate)
    return () => window.removeEventListener('hashchange', navigate)
  }, [])

  function close() {
    history.replaceState(history.state, '', location.pathname + location.search)
    setHash('')
  }

  function samples(presentation: Presentation) {
    const single = presentation === 'link' || presentation === 'tag'
    const options = { ...props, presentation }
    return (
      <div className="w-full min-w-0" data-presentation={presentation}>
        <FieldLayoutGroup>
          {single && <Sample {...options} target="Artist" records={artists} onCreate={record => setArtists([record, ...artists])} />}
          <Sample {...options} target="User" restricted={restricted} records={owners} />
          {(single || mode === 'all') && <Sample {...options} polymorphic={polymorphic} restricted={restricted}
            records={mixed} onCreate={record => setMixed([record, ...mixed])} />}
        </FieldLayoutGroup>
      </div>
    )
  }

  return (
    <>
      {mode === 'all' ? (
        <div className="grid w-full min-w-0 grid-cols-1 gap-3">
          {table && !linear && !restricted && <TableSample {...props} records={artists} onCreate={record => setArtists([record, ...artists])} />}
          {presentations.map(presentation => (
            <section key={presentation} className="rounded-lg border-card border-outline bg-surface p-2 sm:p-3">
              <h2 className={`${textClasses('h6')} px-3 py-1`}>{t(headings[presentation])}</h2>
              {samples(presentation)}
            </section>
          ))}
        </div>
      ) : <>{samples('link')}{mode === 'basic' && samples('tags')}</>}
      <Modal open={!!card} title={card?.label ?? t('recordLabel')} onClose={close}>
        {card && (
          <section className="w-82 max-w-full">
            <div className="flex items-center gap-2 border-b-rule border-divider p-1.25">
              {card.avatar && <ControlAvatar avatar={card.avatar} className="size-control-lg text-accent" />}
              <h3 className="flex-1 truncate font-semibold">{card.label}</h3>
              <ButtonControl label={t('close')} iconOnly leading={<IconX />} onClick={close}
                appearance={{ dark, variant: 'ghost', tone: 'content', radius: defaultAppearance.radius, border: defaultAppearance.border }} />
            </div>
            <FieldSet usage="card" layout="tile">
              {card.object && <CrmValue label={t('objectType')} fieldType="enum"
                value={polymorphic?.objects.find(item => item.key === card.object)?.label ?? card.object} />}
              <CrmValue label={t('uuid')} fieldType="uuid" value={card.id} />
            </FieldSet>
          </section>
        )}
      </Modal>
    </>
  )
}
