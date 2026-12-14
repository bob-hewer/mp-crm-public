import { useState } from 'react'
import { ButtonControl } from '../ui/ActionControls'
import { CrmValue } from '../ui/CrmField'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { TextEntry, useBuilderLabels } from './BuilderFields'
import { caption, setting, type Manager } from './builder-model'

export function BuilderMetadata({ dark, data, reload, open }: {
  dark: boolean; data: Manager; reload: () => void; open: (key: string) => void
}) {
  const { b, action, t, i18n } = useBuilderLabels(dark)
  const [query, search] = useState('')
  const rows = data.objects.flatMap(object => {
    const base = { object: object.key, name: caption(object), key: object.key }
    const archived = setting(object, 'archived')?.value
    const entries = archived ? [base] : []
    for (const field of object.fields ?? []) {
      if (setting(field, 'archived')?.value) {
        entries.push({ ...base, key: object.key + '.' + field.key, name: caption(field) })
      }
    }
    return entries
  })
  return <>
    <div className="flex flex-wrap items-end gap-3">
      <CrmValue fieldType="text" label={b('revision')} widthUnits="full" value={data.revision} framed />
      <ButtonControl label={b('refreshMetadata')} appearance={action} onClick={reload} />
    </div>
    <Alert dark={dark} tone="info" title={b('metadataSource')} description={b('metadataLimits')} />
    <TextEntry dark={dark} label={b('findArchive')} value={query} required={false} change={search} />
    <RecordTable label={b('archived')} rowId={row => row.key} onRowOpen={row => open(row.object)}
      data={rows.filter(row => [row.key, row.name].some(value =>
        value.toLocaleLowerCase(i18n.locale).includes(query.trim().toLocaleLowerCase(i18n.locale))))}
      emptyLabel={t('empty')} columns={[
        { id: 'key', header: b('archivePath'), accessorFn: row => row.key },
        { id: 'label', header: b('archived'), accessorFn: row => row.name },
      ]} />
  </>
}
