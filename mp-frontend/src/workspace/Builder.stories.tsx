import { I18nProvider } from '@lingui/react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useMemo, useRef, useState } from 'react'
import { createI18n } from '../i18n'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ControlPortalContext } from '../ui/control-portal'
import { FieldSet } from '../ui/field-presentation'
import { usePreviewTheme } from '../ui/preview-theme'
import { FieldEditor } from './BuilderFields'
import { BuilderSettings } from './BuilderSettings'
import { creationTypes, fieldProblem, newField, type Definition, type DraftField, type Manager } from './builder-model'

const priority = '93150104-6193-4f82-9161-211792306466'
const fieldTypes: Manager['fieldTypes'] = ['short_text', 'string_array', 'enum', 'multi_enum', 'boolean', 'datetime', 'duration'].map(key => ({
  key, instanceOpen: true,
  properties: ['description', 'required', 'protected', 'hidden', 'showInFeed', 'editability',
    ...(['enum', 'multi_enum'].includes(key) ? ['allowCustomOptions', 'defaultValue'] : [])]
    .map(name => ({ path: '/settings/' + name, editable: true,
      ...(name === 'editability' && { declaration: { choices: ['editable', 'read_only', 'read_only_after_create', 'api_only'] } }) })),
}))
const allowed = new Set(fieldTypes.map(type => type.key))
const object: Definition = {
  settings: { color: 'teal', icon: 'shopping-cart', kanbanEnabled: true, kanbanField: 'priority' },
  fields: { priority: { type: 'enum', settings: { optionSource: { kind: 'catalog', catalogId: priority } } } },
}

function Example({ dark, locale, screen }: { dark: boolean; locale: 'ru' | 'en'; screen: 'settings' | 'enum' | 'multi_enum' }) {
  const { style } = usePreviewTheme(dark)
  const portal = useRef<HTMLDivElement>(null)
  const i18n = useMemo(() => createI18n([locale]), [locale])
  const [client] = useState(() => new QueryClient())
  const [draft, update] = useState(object)
  const [fields, addFields] = useState<DraftField[]>([])
  const [name, rename] = useState(locale === 'ru' ? 'Заказ' : 'Order')
  const [key, setKey] = useState('Order')
  const [open, show] = useState(true)
  const [field, save] = useState<DraftField>()
  const [catalogs, setCatalogs] = useState<Manager['optionCatalogs']>(() => ({
    [priority]: { name: locale === 'ru' ? 'Приоритет' : 'Priority', options: [
      { key: 'urgent', label: 'Срочно', icon: 'flame', color: 'rose', labels: { en: 'Urgent' } },
      { key: 'normal', label: 'Обычный', icon: 'circle', color: 'teal', labels: { en: 'Normal' } },
    ] },
  }))
  const title = i18n._('builder.add')
  return <I18nProvider i18n={i18n}><QueryClientProvider client={client}>
    <div className="min-h-screen bg-page p-4 text-content" style={style}>
      <div ref={portal} />
      <ControlPortalContext.Provider value={portal}><FieldSet usage="admin" locale={locale}>
        <div className="mx-auto max-w-[960px]">
          {screen === 'settings' ? <BuilderSettings dark={dark} object={key} name={name} setKey={setKey} setName={rename}
            draft={draft} update={update} fields={fields} addFields={addFields} catalogs={catalogs} allowed={allowed} checked={false} /> :
            <ButtonControl label={title} appearance={dialogSecondary(dark)} onClick={() => show(true)} />}
          {screen !== 'settings' && open && <FieldEditor key={screen} dark={dark} title={title} csrfToken="" fieldTypes={fieldTypes}
            types={creationTypes(fieldTypes, false)} initial={field ?? { ...newField(), type: screen }}
            objects={[]} object={key} local={[]} catalogs={catalogs} targets={[]} allowPipeline={false} conditions={new Map()}
            problem={next => fieldProblem(next, [], new Set(), new Map())} close={() => show(false)}
            apply={(next, options) => {
              if (options) setCatalogs({ ...catalogs, [priority]: { ...catalogs[priority], options } })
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
