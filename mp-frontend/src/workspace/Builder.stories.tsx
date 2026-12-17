import { I18nProvider } from '@lingui/react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useMemo, useRef, useState } from 'react'
import { createI18n } from '../i18n'
import { defaultPriorities } from '../ui/card/CardPriority'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ControlPortalContext } from '../ui/control-portal'
import { FieldSet } from '../ui/field-presentation'
import { usePreviewTheme } from '../ui/preview-theme'
import { FieldEditor } from './BuilderFields'
import { BuilderSettings } from './BuilderSettings'
import { creationTypes, fieldProblem, newField, type Definition, type DraftField, type Manager, type NewTitle } from './builder-model'

const stage = '93150104-6193-4f82-9161-211792306466'
const systemPriority = '32560892-a992-4ae3-96d2-5e7745fa0788'
const fieldTypes: Manager['fieldTypes'] = ['short_text', 'string_array', 'checklist', 'enum', 'multi_enum', 'boolean', 'datetime', 'duration', 'rich_text'].map(key => ({
  key, instanceOpen: true,
  ...(key === 'checklist' && { composition: { collection: true, component: key, attributes: [
    { role: 'text', suffix: 'Text', kind: 'text', storage: 'column' },
    { role: 'checked', suffix: 'Checked', kind: 'boolean', storage: 'column' },
  ] } }),
  properties: ['description', 'required', 'protected', 'hidden', 'showInFeed', 'editability',
    ...(key === 'checklist' ? ['minItems', 'maxItems', 'defaultValue'] : []),
    ...(['enum', 'multi_enum'].includes(key) ? ['allowCustomOptions', 'defaultValue'] : [])]
    .map(name => ({ path: '/settings/' + name, editable: true,
      ...(name === 'editability' && { declaration: { choices: ['editable', 'read_only', 'read_only_after_create', 'api_only'] } }) })),
}))
const allowed = new Set(fieldTypes.map(type => type.key))
const object: Definition = {
  settings: { color: 'teal', icon: 'shopping-cart' },
  fields: { stage: { type: 'enum', settings: { optionSource: { kind: 'catalog', catalogId: stage } } } },
}

function Example({ dark, locale, screen }: { dark: boolean; locale: 'ru' | 'en'; screen: 'settings' | 'enum' | 'multi_enum' | 'checklist' }) {
  const { style } = usePreviewTheme(dark)
  const portal = useRef<HTMLDivElement>(null)
  const i18n = useMemo(() => createI18n([locale]), [locale])
  const [client] = useState(() => new QueryClient())
  const [draft, update] = useState(object)
  const [fields, addFields] = useState<DraftField[]>([])
  const [name, rename] = useState(locale === 'ru' ? 'Заказ' : 'Order')
  const [key, setKey] = useState('Order')
  const [firstTitle, setTitle] = useState<NewTitle>({ key: 'name' })
  const [open, show] = useState(true)
  const [field, save] = useState<DraftField>()
  const [catalogs, setCatalogs] = useState<Manager['optionCatalogs']>(() => ({
    [systemPriority]: { name: i18n._('builder.priorityEnabled'), factoryObject: 'Task', factoryField: 'priority',
      options: defaultPriorities.map(item => ({ ...item, label: i18n._('tasks.' + item.key) })) },
    [stage]: { name: locale === 'ru' ? 'Этап' : 'Stage', options: [
      { key: 'new', label: 'Новый', icon: 'circle', color: 'teal', labels: { en: 'New' } },
      { key: 'closed', label: 'Закрыт', icon: 'check', color: 'blue', labels: { en: 'Closed' } },
    ] },
  }))
  const title = i18n._('builder.add')
  return <I18nProvider i18n={i18n}><QueryClientProvider client={client}>
    <div className="min-h-screen bg-page p-4 text-content" style={style}>
      <div ref={portal} />
      <ControlPortalContext.Provider value={portal}><FieldSet usage="admin" locale={locale}>
        <div className="mx-auto max-w-[960px]">
          {screen === 'settings' ? <BuilderSettings dark={dark} object={key} name={name} setKey={setKey} setName={rename}
            firstTitle={firstTitle} setTitle={setTitle} draft={draft} update={update} fields={fields} addFields={addFields}
            catalogs={catalogs} allowed={allowed} checked={false} /> :
            <ButtonControl label={title} appearance={dialogSecondary(dark)} onClick={() => show(true)} />}
          {screen !== 'settings' && open && <FieldEditor key={screen} dark={dark} title={title} csrfToken="" fieldTypes={fieldTypes}
            types={creationTypes(fieldTypes, false)} initial={field ?? { ...newField(), type: screen }}
            objects={[]} object={key} local={[]} catalogs={catalogs} targets={[]} allowPipeline={false} conditions={new Map()}
            problem={next => fieldProblem(next, [], new Set(), new Map())} close={() => show(false)}
            apply={(next, options) => {
              if (options && next.catalog) setCatalogs({ ...catalogs, [next.catalog]: { ...catalogs[next.catalog], options } })
              save(next)
              show(false)
            }} />}
        </div>
      </FieldSet></ControlPortalContext.Provider>
    </div>
  </QueryClientProvider></I18nProvider>
}

const meta = { title: 'Components/Builder', component: Example,
  args: { dark: true, locale: 'ru', screen: 'settings' }, parameters: { layout: 'fullscreen' } } satisfies Meta<typeof Example>
export default meta
type Story = StoryObj<typeof meta>
export const Settings: Story = {}
export const Enum: Story = { args: { screen: 'enum' } }
export const Multienum: Story = { args: { screen: 'multi_enum' } }
export const Checklist: Story = { args: { screen: 'checklist' } }
