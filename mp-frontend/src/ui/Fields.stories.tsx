import { Button } from '@base-ui/react/button'
import { setupI18n } from '@lingui/core'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { IconRefresh } from '@tabler/icons-react'
import { useMemo, useRef, useState } from 'react'
import en from '../../resources/i18n/en/fields.json'
import ru from '../../resources/i18n/ru/fields.json'
import { SpecialFields } from './SpecialFields'
import { InterfaceSettings } from './InterfaceSettings'
import { ExpressionSamples } from './ExpressionSamples'
import { previewTool } from './PreviewHeader'
import { RelationSamples } from './RelationSamples'
import { TiledField, TiledValue } from './TiledField'
import { SwitchControl } from './ValueControls'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'
import { FieldSample, sections, staticValues, type FieldLabels } from './field-samples'
import { initialThemes, themeVariables } from './order-theme'
import { primitiveMessages } from './primitive-preview'
import { textClasses } from './typography'

const messages = {
  en: { ...primitiveMessages.en, ...en },
  ru: { ...primitiveMessages.ru, ...ru satisfies typeof en },
}
const block = 'rounded-lg border-card border-outline bg-surface p-2 sm:p-3'
const heading = `${textClasses('h6')} px-3 py-1`

function Fields({ locale: initialLocale, restricted = false, relationsOnly = false }: { locale: 'ru' | 'en'; restricted?: boolean; relationsOnly?: boolean }) {
  const [locale, setLocale] = useState(initialLocale)
  const i18n = useMemo(() => setupI18n({ locale, messages }), [locale])
  const t: FieldLabels = key => i18n._(key)
  const [dark, setDark] = useState(false)
  const [disabled, setDisabled] = useState(false)
  const [showTypes, setTypes] = useState(false)
  const [revision, reset] = useState(0)
  const portal = useRef<HTMLDivElement>(null)
  const toggle = { ...defaultAppearance, dark, variant: 'none', size: 'sm', fontSize: 'sm' } as const
  const label = (type: keyof typeof en) => showTypes ? type : t(type)

  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={themeVariables(initialThemes[dark ? 'dark' : 'light'], dark)}
        className={`min-h-dvh bg-page px-3 py-5 font-sans text-content sm:p-6 ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        <div className="mx-auto max-w-340">
          <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h1 className={textClasses('h3')}>{t(relationsOnly ? 'relationsAndCollections' : 'title')}</h1>
            <div className="flex flex-wrap items-center gap-2">
              <div>
                <SwitchControl label={t('disabled')} checked={disabled} onCheckedChange={setDisabled} appearance={toggle} />
              </div>
              <div>
                <SwitchControl label={t('types')} checked={showTypes} onCheckedChange={setTypes} appearance={toggle} />
              </div>
              <Button className={previewTool} onClick={() => reset(revision + 1)}>
                <IconRefresh className="size-4" />{t('reset')}
              </Button>
              <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
            </div>
          </header>
          <div className="grid grid-cols-1 gap-3" key={revision}>
            {!relationsOnly && <section className={block}>
              <h2 className={heading}>{t('expressions')}</h2>
              <div className="flex flex-wrap items-start">
                <ExpressionSamples t={t} dark={dark} disabled={disabled} showTypes={showTypes} />
              </div>
            </section>}
            <RelationSamples key={String(restricted)} restricted={restricted} locale={locale} t={t} dark={dark} disabled={disabled} showTypes={showTypes} />
            {Object.entries(sections).filter(([section]) => !relationsOnly || section === 'collections').map(([section, types]) => (
              <section key={section} className={block}>
                <h2 className={heading}>{t(section as keyof typeof sections)}</h2>
                <div className="flex flex-wrap items-start">
                  {types.map(fieldType => (
                    <TiledField key={fieldType} fieldType={fieldType} label={label(fieldType)} dark={dark}
                      disabled={disabled} required={fieldType === 'short_text'}>
                      {control => <FieldSample {...control} fieldType={fieldType} locale={locale} t={t} />}
                    </TiledField>
                  ))}
                </div>
              </section>
            ))}
            {!relationsOnly && <section className={block}>
              <h2 className={heading}>{t('specialFields')}</h2>
              <SpecialFields t={t} dark={dark} disabled={disabled} showTypes={showTypes} />
            </section>}
            {!relationsOnly && <section className={block}>
              <h2 className={heading}>{t('calculated')}</h2>
              <div className="flex flex-wrap items-start">
                {Object.entries(staticValues(t)).map(([fieldType, value]) => (
                  <TiledValue key={fieldType} fieldType={fieldType} label={label(fieldType as keyof typeof en)} value={value} disabled={disabled} />
                ))}
              </div>
            </section>}
          </div>
        </div>
        <div ref={portal} />
      </main>
    </ControlPortalContext.Provider>
  )
}

const meta = { title: 'Foundations/Fields', component: Fields } satisfies Meta<typeof Fields>
export default meta
type Story = StoryObj<typeof meta>
export const Russian: Story = { args: { locale: 'ru' } }
export const English: Story = { args: { locale: 'en' } }
export const Relations: Story = { args: { locale: 'ru', relationsOnly: true } }
export const RestrictedRelations: Story = { args: { locale: 'ru', restricted: true } }
