import { Button } from '@base-ui/react/button'
import { setupI18n } from '@lingui/core'
import { IconRefresh } from '@tabler/icons-react'
import { useMemo, useRef, useState } from 'react'
import en from '../../resources/i18n/en/fields.json'
import ru from '../../resources/i18n/ru/fields.json'
import { FieldLayoutGroup, FieldSet } from './field-presentation'
import { SpecialFields } from './SpecialFields'
import { InterfaceSettings } from './InterfaceSettings'
import { ExpressionSamples } from './ExpressionSamples'
import { previewTool } from './PreviewHeader'
import { RelationSamples } from './RelationSamples'
import { CrmField, CrmValue } from './CrmField'
import { SwitchControl } from './ValueControls'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'
import { FieldSample, sections, staticValues, type FieldLabels } from './field-samples'
import { usePreviewTheme } from './preview-theme'
import { primitiveMessages } from './primitive-preview'
import { textClasses } from './typography'

const messages = {
  en: { ...primitiveMessages.en, ...en },
  ru: { ...primitiveMessages.ru, ...ru satisfies typeof en },
}
const block = 'rounded-lg border-card border-outline bg-surface p-2 sm:p-3'
const heading = `${textClasses('h6')} px-3 py-1`

export type FieldPreviewOptions = {
  locale: 'ru' | 'en'
  restricted?: boolean
  relationsOnly?: boolean
  attachmentsOnly?: boolean
  linear?: boolean
  admin?: boolean
}

export function Fields({ locale: initialLocale, restricted = false, relationsOnly = false, attachmentsOnly = false,
  linear: initialLinear = false, admin = false }: FieldPreviewOptions) {
  const [linear, setLinear] = useState(initialLinear)
  const [stretch, setStretch] = useState(false)
  const [segmentBorders, setSegmentBorders] = useState(false)
  const [help, setHelp] = useState(true)
  const [copy, setCopy] = useState(true)
  const usage = admin ? 'admin' : 'card'
  const [locale, setLocale] = useState(initialLocale)
  const i18n = useMemo(() => setupI18n({ locale, messages }), [locale])
  const t: FieldLabels = key => i18n._(key)
  const [dark, setDark] = useState(false)
  const { style } = usePreviewTheme(dark)
  const [disabled, setDisabled] = useState(false)
  const [showTypes, setTypes] = useState(false)
  const [revision, reset] = useState(0)
  const portal = useRef<HTMLDivElement>(null)
  const toggle = { ...defaultAppearance, dark, variant: 'none', size: 'sm', fontSize: 'sm' } as const
  const label = (type: keyof typeof en) => showTypes ? type : t(type)
  const allFields = !attachmentsOnly && !relationsOnly
  const groups = attachmentsOnly ? [] : Object.entries(sections)
    .filter(([section]) => (!relationsOnly || section === 'collections') && (!linear || section !== 'collections'))

  function describe(type: string) {
    const key = ('about_' + type) as keyof typeof en
    return Object.hasOwn(en, key) ? t(key) : undefined
  }

  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={style}
        className={`min-h-dvh bg-page px-3 py-5 font-sans text-content sm:p-6 ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        <div ref={portal} />
        <div className="mx-auto max-w-340">
          <header className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <h1 className={textClasses('h3')}>{t(attachmentsOnly ? 'attachments' : relationsOnly ? 'relationsAndCollections' : admin ? 'adminFields' : 'cardFields')}</h1>
            <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
          </header>
          <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1">
            <div><SwitchControl label={t('linear')} checked={linear} onCheckedChange={setLinear} appearance={toggle} /></div>
            {linear && <div><SwitchControl label={t('stretch')} checked={stretch} onCheckedChange={setStretch} appearance={toggle} /></div>}
            {!attachmentsOnly && <div><SwitchControl label={t('segmentBorders')} checked={segmentBorders} onCheckedChange={setSegmentBorders} appearance={toggle} /></div>}
            {!attachmentsOnly && <div><SwitchControl label={t('fieldHelp')} checked={help} onCheckedChange={setHelp} appearance={toggle} /></div>}
            {!admin && <div><SwitchControl label={t('fieldCopy')} checked={copy} onCheckedChange={setCopy} appearance={toggle} /></div>}
            <div>
              <SwitchControl label={t('disabled')} checked={disabled} onCheckedChange={setDisabled} appearance={toggle} />
            </div>
            {!attachmentsOnly && <div>
              <SwitchControl label={t('types')} checked={showTypes} onCheckedChange={setTypes} appearance={toggle} />
            </div>}
            <Button className={previewTool} onClick={() => reset(revision + 1)}>
              <IconRefresh className="size-4" />{t('reset')}
            </Button>
          </div>
          <FieldSet locale={locale} layout={linear ? 'linear' : 'tile'} usage={usage} stretch={stretch} segmentBorders={segmentBorders}
            describe={help ? describe : undefined}
            copy={copy && !admin ? { copy: t('copyField'), copied: t('fieldCopied'), failed: t('fieldCopyFailed') } : undefined}>
            <div className="grid grid-cols-1 gap-3" key={revision}>
              {attachmentsOnly && (['large', 'compact'] as const).map(sizeVariant => (
                <section key={sizeVariant} className={block}>
                  <h2 className={heading}>{t(sizeVariant === 'large' ? 'largeDropArea' : 'compactDropArea')}</h2>
                  <FieldLayoutGroup>
                    {[false, true].map(multiple => (
                      <CrmField key={String(multiple)} fieldType="attachments" outline="always" dark={dark} disabled={disabled}
                        label={t(multiple ? 'multipleFiles' : 'singleFile')}>
                        {control => <FieldSample {...control} fieldType="attachments" locale={locale} t={t}
                          attachment={{ multiple, sizeVariant }} />}
                      </CrmField>
                    ))}
                  </FieldLayoutGroup>
                </section>
              ))}
              {admin && !linear && allFields && <section className={block}>
                <h2 className={heading}>{t('expressions')}</h2>
                <div className="flex flex-wrap items-start">
                  <ExpressionSamples t={t} dark={dark} disabled={disabled} showTypes={showTypes} />
                </div>
              </section>}
              {!attachmentsOnly && <RelationSamples key={String(restricted)} restricted={restricted} table={relationsOnly}
                locale={locale} t={t} dark={dark} disabled={disabled} showTypes={showTypes} />}
              {groups.map(([section, types]) => (
                <section key={section} className={block}>
                  <h2 className={heading}>{t(section as keyof typeof sections)}</h2>
                  <FieldLayoutGroup>
                    {types.filter(fieldType => !linear || fieldType !== 'long_text').map(fieldType => (
                      <CrmField key={fieldType} fieldType={fieldType} label={label(fieldType)} dark={dark}
                        widthUnits={fieldType === 'datetimeRange' ? 1.5 : 1} disabled={disabled} required={fieldType === 'short_text'}>
                        {control => <FieldSample {...control} fieldType={fieldType} locale={locale} t={t} />}
                      </CrmField>
                    ))}
                  </FieldLayoutGroup>
                </section>
              ))}
              {!linear && allFields && <section className={block}>
                <h2 className={heading}>{t('specialFields')}</h2>
                <SpecialFields t={t} dark={dark} disabled={disabled} showTypes={showTypes} />
              </section>}
              {allFields && <section className={block}>
                <h2 className={heading}>{t('calculated')}</h2>
                <FieldLayoutGroup>
                  {Object.entries(staticValues(t, locale)).map(([fieldType, value]) => (
                    <CrmValue key={fieldType} fieldType={fieldType} label={label(fieldType as keyof typeof en)} value={value} disabled={disabled} />
                  ))}
                </FieldLayoutGroup>
              </section>}
            </div>
          </FieldSet>
        </div>
      </main>
    </ControlPortalContext.Provider>
  )
}
