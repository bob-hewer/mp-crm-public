import { useState } from 'react'
import { RecordTable } from '../ui/records/RecordTable'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { BuilderDirectory, filterCatalog, useBuilderSearch } from './BuilderCatalog'
import { caption, objectValue, setting, translation, withTranslation, withFieldTranslation, type Definition, type ObjectSummary, type Settings } from './builder-model'

function translated(value?: Settings[string]) {
  return typeof value === 'string' ? value : ''
}

export function TranslationDirectory({ dark, objects, open }: {
  dark: boolean; objects: ObjectSummary[]; open: (key: string) => void
}) {
  const { b, t, i18n } = useBuilderLabels(dark)
  const { query, control } = useBuilderSearch(dark, 'localization')
  return <BuilderDirectory dark={dark} label={i18n._('settings.localization')} controls={control}>
    <RecordTable data={filterCatalog(objects, query, false, i18n.locale)} label={b('translations')} emptyLabel={t('empty')}
      rowId={row => row.key} onRowOpen={row => open(row.key)}
      columns={[
        { id: 'key', header: b('key'), accessorFn: row => row.key },
        { id: 'name', header: b('name'), accessorFn: row => caption(row) },
        ...['en', 'ru'].map(id => ({
          id, header: b('locale.' + id), accessorFn: (row: ObjectSummary) => {
            const labels = objectValue(objectValue(setting(row, 'translations')?.value)[id])
            return [translated(labels.label), translated(labels.pluralLabel)].filter(Boolean).join(' · ') || '—'
          },
        })),
      ]} />
  </BuilderDirectory>
}

export function translationFields(item: ObjectSummary, query: string, locale: string, focused?: string) {
  const eligible = (item.fields ?? []).filter(field => field.open && setting(field, 'label') &&
    !setting(field, 'archived')?.value && !setting(field, 'deleted')?.value)
  if (!query.trim()) return eligible
  // A confirmed rename can stop matching while the user is still typing.
  // Keep the focused input and the original field order until focus moves.
  const matches = new Set(filterCatalog(eligible, query, false, locale, caption, item))
  return eligible.filter(field => field.key === focused || matches.has(field))
}

export function BuilderLocalization({ dark, item, draft, update, query }: {
  query: string
  dark: boolean; item: ObjectSummary; draft: Definition; update: (next: Definition) => void
}) {
  const { b, i18n } = useBuilderLabels(dark)
  const [locale, select] = useState(i18n.locale)
  const [focused, focus] = useState<string>()
  const current = translation(draft.settings, locale)
  const fields = objectValue(current.fields)
  const set = (key: string, value?: Settings[string]) => {
    update({ ...draft, settings: withTranslation(draft.settings ?? {}, locale, key, value) })
  }
  return <>
    <Choice dark={dark} label={b('translationLanguage')} items={['en', 'ru']} value={locale}
      display={id => b('locale.' + id)} change={select} />
    <p className="text-sm text-muted">{b('translationHint')}</p>
    <div className="grid gap-3 sm:grid-cols-2">
      {['label', 'pluralLabel'].filter(key => setting(item, key)).map(key =>
        <TextEntry key={key} dark={dark} label={b('translate.' + key)} value={translated(current[key])}
          description={translated(setting(item, key)?.value)} required={false} change={text => set(key, text)} />)}
    </div>
    <div className="grid gap-3 sm:grid-cols-2">
      {translationFields(item, query, locale, focused).map(field =>
        <div key={field.key} onFocus={() => focus(field.key)} onBlur={() => focus(undefined)}>
          <TextEntry dark={dark} label={caption(field) + ' · ' + field.key}
            value={translated(fields[field.key])} required={false} change={text => {
              update({ ...draft, settings: withFieldTranslation(draft.settings ?? {}, locale, field.key, text) })
            }} />
        </div>)}
    </div>
  </>
}
