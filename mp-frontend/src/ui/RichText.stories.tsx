import { setupI18n } from '@lingui/core'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { IconFileText } from '@tabler/icons-react'
import type { JSONContent } from '@tiptap/react'
import { useMemo, useRef, useState } from 'react'
import fieldsEn from '../../resources/i18n/en/fields.json'
import fieldsRu from '../../resources/i18n/ru/fields.json'
import en from '../../resources/i18n/en/rich-text.json'
import ru from '../../resources/i18n/ru/rich-text.json'
import { InterfaceSettings, type InterfaceLocale } from './InterfaceSettings'
import { RichTextControl, type RichTextValue } from './RichTextControl'
import { defaultAppearance } from './control-appearance'
import { ControlPortalContext } from './control-portal'
import { EditableField } from './field-edit'
import { FieldSet } from './field-presentation'
import { initialThemes, themeVariables } from './order-theme'
import { textClasses } from './typography'

const messages = {
  en: { ...fieldsEn, ...en },
  ru: { ...fieldsRu, ...ru satisfies typeof en },
}
type Translate = (key: keyof typeof messages.en) => string

function sample(t: Translate): RichTextValue {
  const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] })
  return {
    schemaVersion: 1,
    doc: {
      type: 'doc',
      content: [
        { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: t('sampleTitle') }] },
        paragraph(t('summary')),
        { type: 'blockquote', content: [paragraph(t('quote'))] },
        { type: 'paragraph', content: [{ type: 'text', marks: [{ type: 'bold' }], text: t('section') }] },
        { type: 'bulletList', content: [t('taskOne'), t('taskTwo'), t('taskThree')].map(text => ({
          type: 'listItem', content: [paragraph(text)],
        })) },
        paragraph(t('closing')),
      ],
    },
  }
}

function statistics(doc: JSONContent, locale: InterfaceLocale) {
  let paragraphs = 0
  function textOf(node: JSONContent): string {
    if (node.type === 'text') return node.text ?? ''
    if (node.type === 'hardBreak') return '\n'
    if (node.type === 'paragraph') paragraphs++
    // Adjacent text nodes can be parts of one word split by a formatting mark.
    const inline = node.type === 'paragraph' || node.type === 'heading' || node.type === 'codeBlock'
    return node.content?.map(textOf).join(inline ? '' : '\n') ?? ''
  }
  const text = textOf(doc)
  let words = 0
  let characters = 0
  for (const word of new Intl.Segmenter(locale, { granularity: 'word' }).segment(text)) {
    if (word.isWordLike) words++
  }
  for (const character of new Intl.Segmenter(locale).segment(text)) {
    if (character.segment !== '\n') characters++
  }
  return { words, characters, paragraphs }
}

function RichText() {
  const [locale, setLocale] = useState<InterfaceLocale>('ru')
  const [dark, setDark] = useState(false)
  const portal = useRef<HTMLDivElement>(null)
  const i18n = useMemo(() => setupI18n({ locale, messages }), [locale])
  const t: Translate = key => i18n._(key)
  const [value, setValue] = useState(() => sample(t))
  const counts = useMemo(() => statistics(value.doc, locale), [value, locale])
  return (
    <ControlPortalContext.Provider value={portal}>
      <main lang={locale} style={themeVariables(initialThemes[dark ? 'dark' : 'light'], dark)}
        className={`h-dvh bg-page font-sans text-content ${dark ? 'scheme-dark' : 'scheme-light'}`}>
        <div ref={portal} />
        <div className="mx-auto flex h-full w-full max-w-162.5 flex-col gap-2 p-1.25">
          <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 py-1">
            <h1 className={`flex items-center gap-2 ${textClasses('h5')}`}>
              <IconFileText aria-hidden className="hidden size-icon-md text-accent sm:block" />{t('editorTitle')}
            </h1>
            <span className={`hidden items-center gap-1.5 text-muted sm:inline-flex ${textClasses('small')}`}>
              <kbd className="grid size-5 place-items-center rounded border border-control-border bg-surface font-mono text-content">
                {t('commandKey')}
              </kbd>
              {t('commandHint')}
            </span>
            <InterfaceSettings locale={locale} dark={dark} onLocaleChange={setLocale} onDarkChange={setDark} />
          </header>
          <FieldSet usage="admin">
            <EditableField fieldType="rich_text" disabled={false} className="min-h-0 min-w-0 flex-1 rounded-md bg-surface">
              {() => (
                <RichTextControl fillHeight label={t('document')} t={t} appearance={{ ...defaultAppearance, dark }}
                  value={value} onValueChange={setValue} />
              )}
            </EditableField>
          </FieldSet>
          <footer className={`shrink-0 py-1 text-muted ${textClasses('small')}`}>
            <dl aria-label={t('statistics')} className="flex flex-wrap justify-between gap-2">
              {(['words', 'characters', 'paragraphs'] as const).map(key => (
                <div key={key} className="flex gap-1">
                  <dt>{t(key)}</dt>
                  <dd data-stat={key} className="font-medium text-content tabular-nums">{counts[key].toLocaleString(locale)}</dd>
                </div>
              ))}
            </dl>
          </footer>
        </div>
      </main>
    </ControlPortalContext.Provider>
  )
}

const meta = { title: 'Components/Rich Text', component: RichText } satisfies Meta<typeof RichText>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
