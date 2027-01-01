import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { StrictMode, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import labels from '../resources/i18n/ru/fields.json'
import '../src/styles.css'
import '../src/ui/overlay-scroll'
import { LiveRecordFields } from '../src/ui/LiveRecordFields'
import { RecordTitleLink } from '../src/ui/records/RecordTable'
import { LiveRecordTable } from '../src/ui/records/LiveRecordTable'
import { getRecord, queryRecords, type RecordRow } from '../src/records'
import { readRelationMembers, relationCandidate } from '../src/relations'
import { RelationControl, RelationName, type RelationRecord } from '../src/ui/RelationControl'
import { RelationSamples } from '../src/ui/RelationSamples'
import { InputControl, ToggleControl, segmentButtonAppearance } from '../src/ui/ActionControls'
import { ControlGroup, FieldGroup } from '../src/ui/ControlGroup'
import { CrmField, type FieldControl } from '../src/ui/CrmField'
import { RecordFields, useFieldDraft } from '../src/ui/field-edit'
import { FieldSet } from '../src/ui/field-presentation'
import { FieldSample } from '../src/ui/field-samples'
import { ControlPortalContext } from '../src/ui/control-portal'
import { initialThemes, themeVariables } from '../src/ui/order-theme'
import { primitiveMessages } from '../src/ui/primitive-preview'
import { RecordInput } from '../src/workspace/RecordInput'
import type { FieldInfo } from '../src/workspace/schema'

const messages = { ...primitiveMessages.ru, ...labels }
const album = { object: 'Album', id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc' }
const recordHref = (record: RelationRecord) => '#/records/User/' + record.id

function Title(control: FieldControl) {
  const [value, onValueChange] = useFieldDraft<string>(labels.name, name => ({ name }), row => String(row.values.name))
  return <InputControl {...control} value={value} onValueChange={onValueChange} />
}

function Candidates() {
  const [value, setValue] = useState<RelationRecord | null>(null)
  const { data } = useQuery({
    queryKey: ['candidates'],
    queryFn: () => queryRecords('User', {
      source: album,
      candidateField: 'owner', includeAvatar: true, includeCover: false,
    }, 'fixture'),
  })
  if (!data) return null
  return (
    <CrmField fieldType="relation" label={labels.relation} dark={false}>
      {control => <RelationControl {...control} labels={messages} value={value} onValueChange={setValue}
        records={data.items.map(row => relationCandidate(row, 'name', labels.recordLabel))}
        recordHref={recordHref} />}
    </CrmField>
  )
}

function Members() {
  const { data } = useQuery({
    queryKey: ['members'],
    queryFn: ({ signal }) => getRecord(album.object, album.id, { relation: 'people' }, signal),
  })
  if (!data) return null
  const members = readRelationMembers(data, 'people', 'many', labels.recordLabel)
  return (
    <CrmField fieldType="relation_many" label={labels.relation_many} dark={false}>
      {control => members?.map((value, index) => (
        <div key={value.id ?? index} data-field-view="">
          <RelationName value={value} appearance={control.appearance} recordHref={recordHref} />
        </div>
      ))}
    </CrmField>
  )
}

function Price(control: FieldControl) {
  const [value, change] = useFieldDraft({ priceValue: '', priceCurrency: '' }, tuple => tuple, row => ({
    priceValue: String(row.values.priceValue), priceCurrency: String(row.values.priceCurrency),
  }))
  return <ControlGroup {...control} growIndex={0}>
    <InputControl {...control} value={value.priceValue} onValueChange={priceValue => change({ ...value, priceValue })} />
    <InputControl {...control} label={labels.currency} value={value.priceCurrency}
      onValueChange={priceCurrency => change({ ...value, priceCurrency })} />
  </ControlGroup>
}

const columns = Array.from({ length: 60 }, (_, i) => {
  const id = i === 0 ? 'name' : i === 1 ? 'owner.phone' : 'field' + i
  return { id, header: id, sortAttribute: i === 30 ? 'field30Value' : id,
    accessorFn: (row: RecordRow) => row.values[id] ?? row.relatedValues?.[id] }
})

function LiveSamples({ table }: { table: boolean }) {
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<RecordRow>()
  const [status, setStatus] = useState('')
  const [total, setTotal] = useState<number>()
  if (table) return <div className="w-full">
    <input type="search" aria-label={messages.search} value={search} onChange={event => setSearch(event.target.value)} />
    <output data-status={status} data-total={total}>{String(selected?.values.name ?? '')}</output>
    <LiveRecordTable object={album.object} csrfToken="fixture" label={labels.name} emptyLabel={messages.empty}
      renderCell={(row, key, content) => key === 'name'
        ? <RecordTitleLink href={'#' + row.id} onOpen={() => setSelected(row)}>{content}</RecordTitleLink> : content}
      onStatusChange={setStatus} onTotalChange={setTotal}
      query={search ? { search } : undefined} viewport={{ height: 320, columnWidth: 160 }} columns={columns} />
  </div>
  return <LiveRecordFields {...album} csrfToken="fixture" error={labels.saveFailed} conflict={labels.saveConflict}
    query={{ fields: ['name', 'owner', 'people', 'price', 'related'],
      relatedFields: ['owner.phone', 'related:Company.name', 'related:Project.name'] }}>
    {row => <>
      <CrmField fieldType="short_text" label={labels.short_text} dark={false}>
        {control => <Title {...control} />}
      </CrmField>
      <CrmField fieldType="currency" label={labels.currency} dark={false}>
        {control => <Price {...control} />}
      </CrmField>
      <output>{String(row.relatedValues?.['owner.phone'] ?? '')}</output>
      <span data-related="">{String(row.relatedValues?.['related:Company.name'] ?? row.relatedValues?.['related:Project.name'] ?? '')}</span>
      <RelationSamples locale="ru" t={key => messages[key]} dark={false} disabled={false}
        mode="basic" showTypes={false} />
    </>}
  </LiveRecordFields>
}

const dark = location.search === '?schema&dark'

function SchemaFields() {
  const [values, setValues] = useState<RecordRow['values']>({ ownerId: null, ownerName: null, tags: [], due: null,
    emails: [], contacts: [], officeKind: null, officeValue: null, officeLabel: null, reviewerId: null, reviewerName: null })
  const attribute = (key: string, role = 'value') => ({ key, role, kind: 'text', sortable: false })
  const base = { create: true, update: true, multiple: false }
  const fields: Record<string, FieldInfo> = {
    owner: { ...base, type: 'relation', relation: 'one', targets: ['User'],
      attributes: [attribute('ownerId', 'id'), attribute('ownerName', 'name')] },
    people: { ...base, type: 'relation_many', multiple: true, relation: 'many', targets: ['User'],
      attributes: [attribute('peopleId', 'id'), attribute('peopleName', 'name')] },
    tags: { ...base, type: 'multi_enum', multiple: true, settings: { options: ['demo', 'art'] }, attributes: [attribute('tags')] },
    emails: { ...base, type: 'multi_email', multiple: true, attributes: [attribute('emails')] },
    contacts: { ...base, type: 'multi_contact', multiple: true,
      attributes: [attribute('contactsKind', 'kind'), attribute('contactsValue'), attribute('contactsLabel', 'label')] },
    office: { ...base, type: 'contact',
      attributes: [attribute('officeKind', 'kind'), attribute('officeValue'), attribute('officeLabel', 'label')] },
    due: { ...base, type: 'date', attributes: [attribute('due')] },
    notes: { ...base, type: 'rich_text', attributes: [attribute('notes')] },
  }
  return <div>
    {Object.entries(fields).map(([name, field]) => <RecordInput key={name} name={name} field={field} row={{ ...album, values }}
      mode="create" csrfToken="fixture" revision={7} dark={dark} onChange={patch => setValues(old => ({ ...old, ...patch }))} />)}
    <output>{JSON.stringify(values)}</output>
  </div>
}

function Samples() {
  if (location.search === '?schema' || dark) return <SchemaFields />
  if (location.search === '?schema&linear') return <div className="w-full"><FieldSet layout="linear"><SchemaFields /></FieldSet></div>
  if (location.search.startsWith('?live')) return <LiveSamples table={location.search === '?live-table'} />
  if (location.search === '?members') return <Members />
  if (location.search === '?thumbnails') return <Candidates />
  if (location.search === '?actions') return (
    <CrmField fieldType="short_text" label={labels.short_text} dark={false}>
      {control => (
        <FieldGroup {...control} growIndex={0}>
          <InputControl {...control} defaultValue={labels.name} />
          <ToggleControl label={messages.pin} appearance={segmentButtonAppearance(control.appearance)} activeTone="accent" />
        </FieldGroup>
      )}
    </CrmField>
  )
  const params = new URLSearchParams(location.search)
  const relations = <RelationSamples locale="ru" t={key => messages[key]} dark={false} disabled={false}
    showTypes={false} restricted={params.has('restricted')}
    mode={params.has('all') ? 'all' : params.has('record') ? 'single' : 'basic'} />
  if (params.has('record')) return (
    <RecordFields {...album} version={4}
      csrfToken="fixture" error={labels.saveFailed} conflict={labels.saveConflict}>
      {relations}
      <CrmField fieldType="short_text" label={labels.short_text} dark={false}>
        {control => <Title {...control} />}
      </CrmField>
    </RecordFields>
  )
  return (
    <>
      {relations}
      {(['currency', 'long_text', 'string_array', 'multi_enum', 'phone', 'multi_phone', 'contact', 'multi_contact'] as const).map(fieldType => (
        <CrmField key={fieldType} fieldType={fieldType} label={labels[fieldType]} dark={false}>
          {control => <FieldSample {...control} fieldType={fieldType} t={key => messages[key]} />}
        </CrmField>
      ))}
    </>
  )
}

function Fixture() {
  const portal = useRef<HTMLDivElement>(null)
  return (
    <ControlPortalContext.Provider value={portal}>
      <div style={themeVariables(dark ? initialThemes.dark : initialThemes.light, dark)} className="font-sans text-content">
        <div className="flex flex-wrap items-start">
          <Samples />
        </div>
        <div ref={portal} />
      </div>
    </ControlPortalContext.Provider>
  )
}

const client = new QueryClient()
createRoot(document.querySelector('main')!).render(
  <StrictMode><QueryClientProvider client={client}><Fixture /></QueryClientProvider></StrictMode>,
)
