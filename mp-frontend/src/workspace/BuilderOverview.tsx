import { useState } from 'react'
import { CrmValue } from '../ui/CrmField'
import { CardSection } from '../ui/card/CardSection'
import { Alert } from '../ui/feedback/Feedback'
import { RecordTable } from '../ui/records/RecordTable'
import { useBuilderLabels } from './BuilderFields'
import { translationFields } from './BuilderLocalization'
import { indexes } from './BuilderIndexes'
import { optionLabel } from '../ui/catalog-model'
import { catalogOptions } from './BuilderOptions'
import { PipelineDirectory, PipelineHeading } from './BuilderPipelines'
import { caption, catalogLabels, objectValue, pluralCaption, primaryCardFields, setting, type FieldSummary, type Manager, type ObjectSummary } from './builder-model'
import { projectedText } from './Operations'
import { pipelineRows, readGraph, transitionAutomations } from './pipeline-editor'
import { usePipelineLabels } from './pipeline-labels'

const separateTabs = new Set(['indexes', 'pipeline', 'translations'])

// The manager projection can omit whole properties or individual values.
// Render only values the server returned, without inferring editor defaults.
export function PublishedProperties({ dark, item, catalogs }: { dark: boolean; item: FieldSummary | ObjectSummary; catalogs: Manager['optionCatalogs'] }) {
  const { b, i18n, t } = useBuilderLabels(dark)
  const object = 'addFields' in item
  return <div className="grid gap-3 sm:grid-cols-2">
    {object && <CrmValue fieldType="text" widthUnits="full" label={b('key')} value={item.key} framed />}
    {object && item.key === 'Task' && primaryCardFields.map(({ key }) => item.fields?.some(field => field.key === key) &&
      <CrmValue key={key} fieldType="text" widthUnits="full" label={b(key)} value={b('enabled')} framed />)}
    {item.properties?.map(({ path, value }) => {
      if (!path.startsWith('/settings/') || value == null) return null
      const key = path.slice('/settings/'.length)
      if (key === 'implicitName' || separateTabs.has(key) || !object && ['label', 'api', 'query', 'presentation'].includes(key)) return null
      const label = key === 'label' ? b(object ? 'name' : 'fieldName') :
        object && key === 'description' ? b('objectDescription') :
        Object.hasOwn(i18n.messages, 'builder.' + key) ? b(key) : key
      if (key === 'optionSource') {
        const { catalogId } = objectValue(value)
        if (typeof catalogId === 'string' && catalogs[catalogId]) {
          return <CrmValue key={path} fieldType="text" widthUnits="full" label={label} framed value={catalogLabels(catalogs).get(catalogId) ?? catalogId} />
        }
      }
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
      let display = typeof value === 'boolean' ? b(value ? 'enabled' : 'disabled') : String(value)
      if (object) {
        if (key === 'label') display = caption(item)
        if (key === 'pluralLabel') display = pluralCaption(item)
        if (key.endsWith('Field')) {
          const field = item.fields?.find(field => field.key === value)
          if (field && caption(field) !== value) display = caption(field) + ' · ' + value
        }
      }
      return <CrmValue key={path} fieldType="text" widthUnits="full" label={label} framed value={display} />
    })}
  </div>
}

type Props = { dark: boolean; item: ObjectSummary; catalogs: Manager['optionCatalogs']; tab: string }

export function BuilderOverview({ dark, item, catalogs, tab, query }: Props & { query: string }) {
  const { b, t, i18n } = useBuilderLabels(dark)
  const flag = (value?: boolean) => b(value ? 'enabled' : 'disabled')
  if (tab === 'settings') return <PublishedProperties dark={dark} item={item} catalogs={catalogs} />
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
      ...translationFields(item, query, i18n.locale).map(f => ({ key: f.key, label: caption(f), field: true })),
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
  if (tab === 'pipelineTab') return <PublishedPipeline dark={dark} item={item} catalogs={catalogs} />
  return null
}

function PublishedPipeline({ dark, item, catalogs }: Omit<Props, 'tab'>) {
  const { t, i18n } = useBuilderLabels(dark)
  const { t: p } = usePipelineLabels(dark)
  const pipeline = setting(item, 'pipeline')?.value
  const [selected, select] = useState<string>()
  const root = pipeline ? readGraph({ settings: { pipeline } }) : undefined
  if (!root || !pipeline) return <Alert dark={dark} tone="info" title={p('unsupported')} />
  function choices(field?: FieldSummary) {
    const { catalogId } = objectValue(setting(field, 'optionSource')?.value)
    return typeof catalogId === 'string' ? catalogs[catalogId]?.options : setting(field, 'options')?.value
  }
  const selector = choices(item.fields?.find(f => f.key === root.selector))
  const rows = pipelineRows(root, Array.isArray(selector) ? catalogOptions(selector) : [], i18n.locale)
  const row = rows.find(entry => entry.key === selected)
  const graph = row && readGraph({ settings: { pipeline } }, row.key)
  if (!row || !graph) return <PipelineDirectory object={item.key} dark={dark} rows={rows} open={select} />
  const field = item.fields?.find(f => f.key === graph.field)
  const options = choices(field)
  const names = new Map<string, string>()
  if (Array.isArray(options)) for (const option of catalogOptions(options)) {
    names.set(option.key, optionLabel(option, i18n.locale))
  }
  const label = (key: string) => names.get(key) ?? key
  const list = (values?: readonly unknown[]) => values?.map(v => projectedText(v, i18n)).join(', ') || '—'
  return <>
    <PipelineHeading dark={dark} row={row} back={() => select(undefined)} />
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
        { id: 'conditions', header: p('transitionConditions'), accessorFn: row => list(row.conditions) },
        { id: 'before', header: p('beforeSave'), accessorFn: row => list(transitionAutomations(row).filter(item => item.phase === 'before').map(item => item.key)) },
        { id: 'after', header: p('afterSave'), accessorFn: row => list(transitionAutomations(row).filter(item => item.phase === 'after').map(item => item.key)) },
      ]} />
  </>
}
