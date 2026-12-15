import { useState } from 'react'
import { CoverFormatControl, type CoverFormat } from './CoverFormat'
import { RecordImage } from './RecordImage'
import { RichTextControl, type RichTextValue } from './RichTextControl'
import { CrmField, type FieldControl } from './CrmField'
import { useFieldDraft } from './field-edit'
import type { FieldLabels } from './field-samples'

function Notes({ t, ...control }: FieldControl & { t: FieldLabels }) {
  const [value, onValueChange] = useFieldDraft<RichTextValue>(() => ({
    schemaVersion: 1,
    doc: {
      type: 'doc',
      content: [
        { type: 'paragraph', content: [{ type: 'text', marks: [{ type: 'bold' }], text: t('notesHeading') }] },
        { type: 'bulletList', content: [t('notesMix'), t('notesDelivery')].map(text => ({
          type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        })) },
      ],
    },
  }))
  return <RichTextControl {...control} t={t} value={value} onValueChange={onValueChange} />
}

export function SpecialFields({ t, dark, disabled, showTypes }: {
  t: FieldLabels; dark: boolean; disabled: boolean; showTypes: boolean
}) {
  const [coverFormat, setCoverFormat] = useState<CoverFormat>('portrait')
  const [image, select] = useState<File | null>(null)
  return (
    <div className="flex flex-wrap items-start">
      <CrmField fieldType="rich_text" label={showTypes ? 'rich_text' : t('rich_text')} dark={dark} disabled={disabled} widthUnits={1.5}>
        {control => <Notes {...control} t={t} />}
      </CrmField>
      <div data-field-type="image" className="m-1.25 min-w-0 grow basis-108 px-1.25">
        <div className="flex flex-wrap items-start gap-4">
          {(['avatar', 'cover'] as const).map(mode => (
            <RecordImage key={mode} mode={mode} coverFormat={coverFormat} label={showTypes ? 'image · ' + mode : t(mode)}
              dark={dark} disabled={disabled} t={t} value={image} onValueChange={select} />
          ))}
          <div className="grid gap-2">
            <span className="text-xs text-muted">{t('coverFormat')}</span>
            <CoverFormatControl value={coverFormat} onChange={setCoverFormat} dark={dark} t={t} />
          </div>
        </div>
      </div>
    </div>
  )
}
