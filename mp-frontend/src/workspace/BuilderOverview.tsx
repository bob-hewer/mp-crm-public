import { useState } from 'react'
import { CrmValue } from '../ui/CrmField'
import { CardSection } from '../ui/card/CardSection'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { Choice, useBuilderLabels } from './BuilderFields'
import { indexes } from './BuilderIndexes'
import { optionRecord, sharedCatalogs } from './BuilderOptions'
import { caption, objectValue, setting, type FieldSummary, type ObjectSummary } from './builder-model'
import { projectedText } from './Operations'
import { readGraph } from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'

const separateTabs = new Set(['optionCatalogs', 'indexes', 'pipeline', 'translations'])

// The manager projection can omit whole properties or individual values.
// Render only values the server returned, without inferring editor defaults.
export function PublishedProperties({ dark, item }: { dark: boolean; item: FieldSummary }) {
  const { b, i18n, t } = useBuilderLabels(dark)
  const object = 'addFields' in item
  return <div className="grid gap-3 sm:grid-cols-2">
    {object && <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={item.key} framed />}
    {item.properties?.map(({ path, value }) => {
      if (!path.startsWith('/settings/') || value == null) return null
      const key = path.slice('/settings/'.length)
      if (separateTabs.has(key) || !object && ['api', 'query', 'presentation'].includes(key)) return null
      const label = key === 'label' ? b(object ? 'name' : 'fieldName') :
        Object.hasOwn(i18n.messages, 'builder.' + key) ? b(key) : key
      if (typeof value === 'object') return <CardSection key={path} title={label} dark={dark}>
        <div className="max-h-60 min-w-0 overflow-auto">
          <RecordTable label={label} emptyLabel={Array.isArray(value) ? i18n._('operations.emptyList') : i18n._('operations.emptyObject')}
            data={Object.entries(value).map(([name, item]) => ({
              name: Array.isArray(value) ? String(Number(name) + 1) : name, item: projectedText(item, i18n),
            }))} rowId={row => row.name} columns={[
              { id: 'name', header: t(Array.isArray(value) ? 'row' : 'field'), cell: ({ row }) => row.original.name },
              { id: 'item', header: t('value'), cell: ({ row }) =>
                <span className="whitespace-pre-wrap wrap-anywhere">{row.original.item}</span> },
            ]} />
        </div>
      </CardSection>
      return <CrmValue key={path} fieldType="text" widthUnits="full" label={label} framed
        value={typeof value === 'boolean' ? b(value ? 'enabled' : 'disabled') : String(value)} />
    })}
  </div>
}

type Props = { dark: boolean; item: ObjectSummary; objects: ObjectSummary[]; tab: string; catalogId?: string }

export function BuilderOverview({ dark, item, objects, tab, catalogId }: Props) {
  const { b, t } = useBuilderLabels(dark)
  const flag = (value?: boolean) => b(value ? 'enabled' : 'disabled')
  if (tab === 'fields') return <PublishedProperties dark={dark} item={item} />
  if (tab === 'indexes') {
    const data = indexes.safeParse(setting(item, tab)?.value).data
    if (!data) return <Alert dark={dark} tone="info" title={b('noIndexes')} />
    const rows = [...(data.fields ?? []), ...(data.groups ?? []).map(group => ({ ...group, field: group.fields.join(', ') }))]
    return <RecordTable data={rows} rowId={row => row.field} label={b(tab)} emptyLabel={t('empty')} columns={[
      { id: 'key', header: b('fieldKey'), accessorFn: row => row.field },
      { id: 'unique', header: b('unique'), accessorFn: row => flag(row.unique) },
      { id: 'dedup', header: b('dedup'), accessorFn: row => flag(row.dedup) },
    ]} />
  }
  if (tab === 'translations') {
    const translations = objectValue(setting(item, tab)?.value)
    const rows = [
      ...['label', 'pluralLabel'].map(key => ({ key, label: b('translate.' + key), field: false })),
      ...(item.fields ?? []).filter(f => f.open && setting(f, 'label')).map(f => ({ key: f.key, label: caption(f), field: true })),
    ]
    return <RecordTable data={rows} rowId={row => row.field ? 'fields.' + row.key : row.key}
      label={b(tab)} emptyLabel={t('empty')} columns={[
        { id: 'label', header: b('name'), accessorFn: row => row.label },
        ...['en', 'ru'].map(id => ({
          id, header: b('locale.' + id), accessorFn: (row: typeof rows[number]) => {
            const messages = objectValue(translations[id])
            const value = (row.field ? objectValue(messages.fields) : messages)[row.key]
            return typeof value === 'string' ? value : '—'
          },
        })),
      ]} />
  }
  if (tab === 'optionCatalogs') {
    const catalogs = objectValue(setting(item, tab)?.value)
    const rows = Object.entries(catalogs).flatMap(([id, entries]) => {
      if (catalogId && id !== catalogId || !Array.isArray(entries)) return []
      return entries.flatMap(entry => {
        const row = optionRecord(entry)
        return row ? [{ ...row, id }] : []
      })
    })
    return <RecordTable data={rows} rowId={row => row.id + ':' + row.key} label={b(tab)} emptyLabel={t('empty')} columns={[
      { id: 'label', header: b('valueName'), accessorFn: row => row.label },
      { id: 'key', header: b('valueKey'), accessorFn: row => row.key },
      { id: 'active', header: b('active'), accessorFn: row => flag(row.active) },
      { id: 'id', header: b('listKey'), accessorFn: row => row.id },
    ]} />
  }
  if (tab === 'pipelineTab') return <PublishedPipeline dark={dark} item={item} objects={objects} />
  return null
}

function PublishedPipeline({ dark, item, objects }: Pick<Props, 'dark' | 'item' | 'objects'>) {
  const { t, i18n } = useBuilderLabels(dark)
  const { t: p } = usePipelineLabels(dark)
  const pipeline = setting(item, 'pipeline')?.value
  const [selected, select] = useState<string>()
  const root = pipeline ? readGraph({ settings: { pipeline } }) : undefined
  const graph = pipeline && (readGraph({ settings: { pipeline } }, selected) ?? root)
  if (!graph) return <Alert dark={dark} tone="info" title={p('unsupported')} />
  const field = item.fields?.find(f => f.key === graph.field)
  const { catalogId } = objectValue(setting(field, 'optionSource')?.value)
  const options = typeof catalogId === 'string' ? sharedCatalogs(objects, '', {}).values[catalogId] : setting(field, 'options')?.value
  const names = new Map<string, string>()
  if (Array.isArray(options)) for (const option of options) {
    const row = optionRecord(option)
    if (row) names.set(row.key, row.label)
  }
  const label = (key: string) => names.get(key) ?? key
  const pipelines = new Map<string, string>()
  if (root?.key && root.selector) {
    const selector = item.fields?.find(f => f.key === root.selector)
    const labels = setting(selector, 'options')?.value
    for (const entry of [root, ...(root.alternatives ?? [])]) {
      if (!entry.key) continue
      const choice = Array.isArray(labels) && labels.map(optionRecord).find(o => o?.key === entry.key)
      pipelines.set(entry.key, choice && choice.label || entry.key)
    }
  }
  const list = (values?: readonly unknown[]) => values?.map(v => projectedText(v, i18n)).join(', ') || '—'
  return <>
    {graph.key && <Choice dark={dark} label={p('title')} items={[...pipelines.keys()]} value={graph.key}
      display={key => pipelines.get(key) ?? key} change={select} />}
    <CrmValue fieldType="text" widthUnits="full" label={p('field')} value={field ? caption(field) : graph.field} framed />
    <RecordTable data={graph.stages} rowId={row => row.key} label={p('stages')} emptyLabel={t('empty')} columns={[
      { id: 'stage', header: p('stage'), accessorFn: row => label(row.key) },
      { id: 'kind', header: p('kind'), accessorFn: row => p(row.kind) },
      { id: 'wip', header: p('wip'), accessorFn: row => row.wip ?? graph.wip ?? '—' },
      { id: 'perAssignee', header: p('perAssignee'), accessorFn: row => row.perAssignee ?? graph.perAssignee ?? '—' },
      { id: 'required', header: p('required'), accessorFn: row => list(row.required) },
      { id: 'entry', header: p('entry'), accessorFn: row => list(row.entry) },
      { id: 'exit', header: p('exit'), accessorFn: row => list(row.exit) },
    ]} />
    <RecordTable data={graph.transitions} rowId={row => JSON.stringify([row.from, row.to])} label={p('transitions')}
      emptyLabel={t('empty')} columns={[
        { id: 'from', header: p('from'), accessorFn: row => label(row.from) },
        { id: 'to', header: p('to'), accessorFn: row => label(row.to) },
        { id: 'roles', header: p('roles'), accessorFn: row => row.roles?.length ? list(row.roles) : p('allRoles') },
        { id: 'required', header: p('required'), accessorFn: row => list(row.required) },
        { id: 'effects', header: p('effects'), accessorFn: row => list(row.effects) },
        { id: 'hooks', header: p('hooks'), accessorFn: row => list(row.hooks) },
      ]} />
  </>
}
