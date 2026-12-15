import { I18nProvider } from '@lingui/react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useMemo, useRef, useState } from 'react'
import { createI18n } from '../i18n'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { ControlPortalContext } from '../ui/control-portal'
import { FieldSet } from '../ui/field-presentation'
import { usePreviewTheme } from '../ui/preview-theme'
import { ListSettings } from './ListSettings'
import type { ViewSettings } from './record-view-settings'
import type { Schema } from './schema'

function Example({ dark, locale, single }: { dark: boolean; locale: 'ru' | 'en'; single: boolean }) {
  const { style } = usePreviewTheme(dark)
  const portal = useRef<HTMLDivElement>(null)
  const i18n = useMemo(() => createI18n([locale]), [locale])
  const [shown, show] = useState(true)
  const [settings, save] = useState<ViewSettings>({})
  const fields = ['name', 'status', 'tags', 'priority', 'assignee', 'list', 'deadline', 'description']
  const schema: Schema = {
    object: 'Task', titleField: 'name', tagField: 'tags', revision: 'example', maxHops: 2,
    fields: Object.fromEntries(fields.map(key => [key, {
      type: key === 'tags' ? 'multi_enum' : key === 'status' || key === 'priority' ? 'enum' : 'short_text',
      attributes: [{ key, role: 'value', kind: 'text', sortable: true }], settings: { label: i18n._('tasks.field.' + key) },
      multiple: key === 'tags', create: true, update: true,
    }])),
  }
  return <I18nProvider i18n={i18n}>
    <div style={style} className="min-h-screen bg-page p-4 text-content">
      <div ref={portal} />
      <ControlPortalContext.Provider value={portal}><FieldSet usage="admin" locale={locale}>
        <ButtonControl label={i18n._('crm.viewSettings')} appearance={dialogSecondary(dark)} onClick={() => show(true)} />
        {shown && <ListSettings dark={dark} schema={schema} settings={{ ...settings, layout: single ? 'singleLine' : 'twoLines' }}
          close={() => show(false)} apply={next => { save(next); show(false) }} />}
      </FieldSet></ControlPortalContext.Provider>
    </div>
  </I18nProvider>
}

const meta = { title: 'Components/Records/List settings', component: Example,
  args: { dark: true, locale: 'ru', single: false }, parameters: { layout: 'fullscreen' } } satisfies Meta<typeof Example>
export default meta
export const Settings: StoryObj<typeof meta> = {}
