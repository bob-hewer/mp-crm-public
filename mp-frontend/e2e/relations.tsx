import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query'
import { StrictMode, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import labels from '../resources/i18n/ru/fields.json'
import '../src/styles.css'
import '../src/ui/overlay-scroll'
import { getRecord, queryRecords } from '../src/records'
import { readRelationMembers, relationCandidate } from '../src/relations'
import { RelationControl, RelationName, type RelationRecord } from '../src/ui/RelationControl'
import { RelationSamples } from '../src/ui/RelationSamples'
import { InputControl, ToggleControl, segmentButtonAppearance } from '../src/ui/ActionControls'
import { ControlGroup } from '../src/ui/ControlGroup'
import { TiledField, type TileControl } from '../src/ui/TiledField'
import { RecordFields, useFieldDraft } from '../src/ui/field-edit'
import { FieldSample } from '../src/ui/field-samples'
import { ControlPortalContext } from '../src/ui/control-portal'
import { initialThemes, themeVariables } from '../src/ui/order-theme'
import { primitiveMessages } from '../src/ui/primitive-preview'

const messages = { ...primitiveMessages.ru, ...labels }
const album = { object: 'Album', id: '439d64f1-2432-4453-a3ba-911d5c9ca0cc' }
const recordHref = (record: RelationRecord) => '#/records/User/' + record.id

function Title(control: TileControl) {
  const [value, onValueChange] = useFieldDraft(labels.name, name => ({ name }))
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
    <TiledField fieldType="relation" label={labels.relation} dark={false}>
      {control => <RelationControl {...control} labels={messages} value={value} onValueChange={setValue}
        records={data.items.map(row => relationCandidate(row, 'name', labels.recordLabel))}
        recordHref={recordHref} />}
    </TiledField>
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
    <TiledField fieldType="relation_many" label={labels.relation_many} dark={false}>
      {control => members?.map((value, index) => (
        <div key={value.id ?? index} data-field-view="">
          <RelationName value={value} appearance={control.appearance} recordHref={recordHref} />
        </div>
      ))}
    </TiledField>
  )
}

function Samples() {
  if (location.search === '?members') return <Members />
  if (location.search === '?thumbnails') return <Candidates />
  if (location.search === '?actions') return (
    <TiledField fieldType="short_text" label={labels.short_text} dark={false}>
      {control => (
        <ControlGroup {...control} growIndex={0}>
          <InputControl {...control} defaultValue={labels.name} />
          <ToggleControl label={messages.pin} appearance={segmentButtonAppearance(control.appearance)} activeTone="accent" />
        </ControlGroup>
      )}
    </TiledField>
  )
  const params = new URLSearchParams(location.search)
  const relations = <RelationSamples locale="ru" t={key => messages[key]} dark={false} disabled={false}
    showTypes={false} restricted={params.has('restricted')}
    mode={params.has('all') ? 'all' : params.has('record') ? 'single' : 'basic'} />
  if (params.has('record')) return (
    <RecordFields {...album} version={4}
      csrfToken="fixture" error={labels.saveFailed} conflict={labels.saveConflict}>
      {relations}
      <TiledField fieldType="short_text" label={labels.short_text} dark={false}>
        {control => <Title {...control} />}
      </TiledField>
    </RecordFields>
  )
  return (
    <>
      {relations}
      {(['currency', 'long_text', 'string_array', 'multi_enum', 'phone', 'multi_phone', 'contact', 'multi_contact'] as const).map(fieldType => (
        <TiledField key={fieldType} fieldType={fieldType} label={labels[fieldType]} dark={false}>
          {control => <FieldSample {...control} fieldType={fieldType} t={key => messages[key]} />}
        </TiledField>
      ))}
    </>
  )
}

function Fixture() {
  const portal = useRef<HTMLDivElement>(null)
  return (
    <ControlPortalContext.Provider value={portal}>
      <div style={themeVariables(initialThemes.light, false)} className="font-sans text-content">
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
