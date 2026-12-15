import { I18nProvider } from '@lingui/react'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { useMemo, useRef, useState } from 'react'
import { createI18n } from '../i18n'
import { ButtonControl, dialogSecondary } from './ActionControls'
import { CatalogDialog, type CatalogValue } from './CatalogDialog'
import { ControlPortalContext } from './control-portal'
import { usePreviewTheme } from './preview-theme'

const sample: CatalogValue = {
  key: 'priority', name: 'Приоритет',
  options: [
    { key: 'urgent', label: 'Срочно', color: 'rose', icon: 'flame', labels: { en: 'Urgent' } },
    { key: 'normal', label: 'Обычный', color: 'primary', labels: { en: 'Normal' } },
    { key: 'later', label: 'Позже', color: 'teal', icon: 'clock', labels: { en: 'Later' } },
  ],
}

function Example({ dark, locale, empty }: { dark: boolean; locale: 'ru' | 'en'; empty: boolean }) {
  const { style } = usePreviewTheme(dark)
  const portal = useRef<HTMLDivElement>(null)
  const i18n = useMemo(() => createI18n([locale]), [locale])
  const [value, setValue] = useState<CatalogValue>(empty ? { key: '', name: '', options: [] } : sample)
  const [open, show] = useState(true)
  return <I18nProvider i18n={i18n}>
    <div className="min-h-screen bg-page p-4 text-content" style={style}>
      {/* The initially open dialog resolves its portal before an ancestor ref is attached. */}
      <div ref={portal} />
      <ControlPortalContext.Provider value={portal}>
        <ButtonControl label={value.name || i18n._('builder.addCatalog')} appearance={dialogSecondary(dark)} onClick={() => show(true)} />
        {open && <CatalogDialog dark={dark} source={value} creating={!value.name}
          usages={['Order.priority', 'Task.priority']} onClose={() => show(false)}
          onSave={next => { setValue(next); show(false) }} />}
      </ControlPortalContext.Provider>
    </div>
  </I18nProvider>
}

const meta = { title: 'Components/Catalog', component: Example, args: { dark: true, locale: 'ru', empty: false },
  parameters: { layout: 'fullscreen' } } satisfies Meta<typeof Example>
export default meta
type Story = StoryObj<typeof meta>
export const Editor: Story = {}
export const Light: Story = { args: { dark: false, locale: 'en' } }
export const NewList: Story = { args: { empty: true } }
