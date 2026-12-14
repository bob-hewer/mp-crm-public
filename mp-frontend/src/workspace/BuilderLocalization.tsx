import { useState } from 'react'
import { RecordTable } from '../ui/records/RecordTable'
import { Choice, TextEntry, useBuilderLabels } from './BuilderFields'
import { filterCatalog } from './BuilderCatalog'
import { caption, objectValue, setting, withSetting, type Definition, type ObjectSummary, type Settings } from './builder-model'

function translated(value?: Settings[string]) {
  return typeof value === 'string' ? value : ''
}

export function TranslationDirectory({ dark, objects, open, readOnly }: {
  readOnly: boolean
  dark: boolean; objects: ObjectSummary[]; open: (key: string) => void
}) {
  const { b, t, i18n } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const available = objects.filter(item => item.open && (readOnly ? setting(item, 'translations')?.value != null : item.instance && setting(item, 'translations')?.editable))
  return <>
    <TextEntry dark={dark} label={b('findObject')} value={query} change={search} required={false} />
    <RecordTable data={filterCatalog(available, query, false, i18n.locale)} label={b('translations')} emptyLabel={t('empty')}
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
  </>
}

export function BuilderLocalization({ dark, item, draft, update }: {
  dark: boolean; item: ObjectSummary; draft: Definition; update: (next: Definition) => void
}) {
  const { b, i18n } = useBuilderLabels(dark)
  const [locale, select] = useState(i18n.locale)
  const [query, search] = useState('')
  const translations = objectValue(draft.settings?.translations)
  const current = objectValue(translations[locale])
  const fields = objectValue(current.fields)
  const set = (key: string, value?: Settings[string]) => {
    const next = withSetting(current, key, value)
    const messages = withSetting(translations, locale, Object.keys(next).length ? next : undefined)
    update({ ...draft, settings: withSetting(draft.settings ?? {}, 'translations', Object.keys(messages).length ? messages : undefined) })
  }
  const eligible = (item.fields ?? []).filter(field => field.open && setting(field, 'label') &&
    !setting(field, 'archived')?.value && !setting(field, 'deleted')?.value)
  return <>
    <Choice dark={dark} label={b('translationLanguage')} items={['en', 'ru']} value={locale}
      display={id => b('locale.' + id)} change={select} />
    <p className="text-sm text-muted">{b('translationHint')}</p>
    <div className="grid gap-3 sm:grid-cols-2">
      {['label', 'pluralLabel'].filter(key => setting(item, key)).map(key =>
        <TextEntry key={key} dark={dark} label={b('translate.' + key)} value={translated(current[key])}
          description={translated(setting(item, key)?.value)} required={false} change={text => set(key, text)} />)}
    </div>
    <TextEntry dark={dark} label={b('findField')} value={query} change={search} required={false} />
    <div className="grid gap-3 sm:grid-cols-2">
      {eligible.filter(field => [caption(field), field.key, translated(fields[field.key])].some(text =>
        text.toLocaleLowerCase(locale).includes(query.trim().toLocaleLowerCase(locale)))).map(field =>
        <TextEntry key={field.key} dark={dark} label={caption(field) + ' · ' + field.key}
          value={translated(fields[field.key])} required={false} change={text => {
            const next = withSetting(fields, field.key, text)
            set('fields', Object.keys(next).length ? next : undefined)
          }} />)}
    </div>
  </>
}
