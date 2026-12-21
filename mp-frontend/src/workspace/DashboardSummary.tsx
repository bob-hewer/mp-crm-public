import { IconTrash } from '@tabler/icons-react'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CrmField } from '../ui/CrmField'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { RecordTable } from '../ui/records/RecordTable'
import { Choice, TextEntry } from './BuilderFields'
import { dimensions, formatMeasure, maxTableMeasures, type Group } from './board-model'
import { maxDimensions, measureOptions, reductions, type Measure, type Summary } from './dashboard-model'
import { useFieldDisplay } from './field-display'
import { useLabels } from './runtime'
import { label, type Schema } from './schema'

type Settings<T> = { dark: boolean; value: T; change: (value: T) => void }

export function MeasureSettings({ dark, value, options, change }: Settings<Measure> & {
  options: ReturnType<typeof measureOptions>
}) {
  const { t, i18n } = useLabels(dark)
  const { op, field, unit } = value
  const available = options.filter(item => item.operations.includes(op))
  const current = available.find(item => item.key === field)
  const operations = reductions.filter(key => key === 'count' || options.some(item => item.operations.includes(key)))
  return <>
    <Choice dark={dark} label={i18n._('dashboard.op')} items={operations} value={op}
      display={key => i18n._('board.' + key)}
      change={key => {
        const next = operations.find(item => item === key)
        if (!next) return
        if (next === 'count') return change({ op: next })
        if (current?.operations.includes(next)) return change({ ...value, op: next })
        const first = options.find(item => item.operations.includes(next))
        change({ op: next, field: first?.key, unit: first?.unit })
      }} />
    {op !== 'count' && <Choice dark={dark} label={t('field')} items={available.map(item => item.key)}
      display={key => available.find(item => item.key === key)?.label ?? key} value={field ?? ''}
      change={key => change({ op, field: key, unit: available.find(item => item.key === key)?.unit })} />}
    {!current?.temporal && <TextEntry dark={dark} label={i18n._('dashboard.unit')} required={false} value={unit ?? ''}
      change={text => change({ ...value, unit: text || undefined })} />}
  </>
}

export function SummarySettings({ schema, dark, value, change }: Settings<Summary> & { schema: Schema }) {
  const { t, i18n, action } = useLabels(dark)
  const { groupBy, measures } = value
  const groups = dimensions(schema)
  const options = measureOptions(schema)
  const groupLabel = i18n._('dashboard.groupFields')
  const next = options.find(item => item.operations.includes('sum')) ?? options[0]
  return <>
    <CrmField standalone dark={dark} label={groupLabel} widthUnits="full" fieldType="multi_enum">
      {control => <MultiChoiceControl {...control} items={groupBy.length === maxDimensions ? groupBy : groups}
        itemLabels={Object.fromEntries(groups.map(key => [key, label(key, schema.fields[key])]))}
        value={groupBy} emptyLabel={i18n._('board.all')} removeLabel={t('remove')}
        onValueChange={keys => { if (keys.length <= maxDimensions) change({ ...value, groupBy: keys }) }} />}
    </CrmField>
    {measures.map((measure, index) => {
      const caption = i18n._('dashboard.metric') + ' ' + (index + 1)
      return <fieldset key={index} aria-label={caption} className="grid min-w-0 grid-cols-1 gap-2 border-t border-divider pt-2">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-semibold">{caption}</span>
          {measures.length > 1 && <ButtonControl label={t('remove') + ' · ' + caption} appearance={{ ...action, tone: 'danger' }}
            leading={<IconTrash />} iconOnly onClick={() => change({ ...value, measures: measures.filter((_, i) => i !== index) })} />}
        </div>
        <MeasureSettings dark={dark} options={options} value={measure}
          change={item => change({ ...value, measures: measures.map((entry, i) => i === index ? item : entry) })} />
      </fieldset>
    })}
    <ButtonControl label={i18n._('dashboard.addMeasure')} appearance={dialogSecondary(dark)}
      disabled={measures.length >= maxTableMeasures} onClick={() => change({
        ...value, measures: [...measures, next
          ? { op: next.temporal ? 'min' : 'sum', field: next.key, unit: next.unit }
          : { op: 'count' }],
      })} />
  </>
}

export function useMeasureFormat(schema: Schema, dark: boolean) {
  const { i18n } = useLabels(dark)
  const display = useFieldDisplay()
  const options = measureOptions(schema)
  return ({ op, field, unit }: Measure) => {
    const source = options.find(item => item.key === field)
    const title = [i18n._('board.' + op), source?.label].filter(Boolean).join(' · ')
    return {
      title,
      value: (raw: Group['values'][number]) => formatMeasure(raw, unit, i18n.locale, source?.field, field ?? '', display),
    }
  }
}

export function SummaryTable<T extends Pick<Group, 'keys' | 'values'>>({ schema, dark, title, summary, groups, select, compact }: {
  schema: Schema; dark: boolean; title: string; summary: Summary; groups: T[]
  compact?: boolean
  select?: (group: T, title: string) => void
}) {
  const { i18n, t } = useLabels(dark)
  const display = useFieldDisplay()
  const format = useMeasureFormat(schema, dark)
  const keys = summary.groupBy.map((key, index) => ({
    id: 'key-' + index, header: label(key, schema.fields[key]), enableSorting: false,
    accessorFn: (row: T) => row.keys[index] === null ? i18n._('board.emptyValue') :
      display(schema.fields[key], { [key]: row.keys[index] }, key),
  }))
  const measures = summary.measures.map((item, index) => {
    const column = format(item)
    return {
      id: 'measure-' + index, header: column.title, enableSorting: false,
      accessorFn: (row: T) => column.value(row.values[index]),
    }
  })
  return <RecordTable<T> label={title} emptyLabel={t('empty')} data={groups} rowId={row => JSON.stringify(row.keys)}
    pagination={compact ? { dark, compact } : undefined}
    columns={[...keys, ...measures]} alignEnd={measures.map(item => item.id)}
    onRowOpen={select && (row => select(row, keys.map(key => key.accessorFn(row)).join(' · ') || title))} />
}
