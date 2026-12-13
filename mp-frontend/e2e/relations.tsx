import { StrictMode, useRef } from 'react'
import { createRoot } from 'react-dom/client'
import labels from '../resources/i18n/ru/fields.json'
import '../src/styles.css'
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

function Title(control: TileControl) {
  const [value, onValueChange] = useFieldDraft(labels.name, name => ({ name }))
  return <InputControl {...control} value={value} onValueChange={onValueChange} />
}

function Samples() {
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
    showTypes={false} restricted={params.has('restricted')} />
  if (params.has('record')) return (
    <RecordFields object="Album" id="439d64f1-2432-4453-a3ba-911d5c9ca0cc" version={4}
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
      {(['currency', 'long_text', 'multi_phone', 'multi_enum', 'relation_many'] as const).map(fieldType => (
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

createRoot(document.querySelector('main')!).render(<StrictMode><Fixture /></StrictMode>)
