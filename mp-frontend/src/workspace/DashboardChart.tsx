import { useQuery } from '@tanstack/react-query'
import { Bar, BarChart, CartesianGrid, Line, LineChart, Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import { ButtonControl } from '../ui/ActionControls'
import { colorAccent } from '../ui/catalog-colors'
import { useBoardLabels } from './Boards'
import { quantity, type Group } from './board-model'
import type { WidgetSource } from './dashboard-source'
import { useFieldDisplay } from './field-display'
import { catalogQuery, useSubject } from './runtime'
import { options, type FieldInfo } from './schema'

const axis = { stroke: 'var(--color-muted)', fontSize: 11, tickLine: false, axisLine: false }

export function DashboardChart<T extends Pick<Group, 'keys' | 'values'>>({ widget, field, groups, dark, measure, select }: {
  widget: WidgetSource; field: FieldInfo; groups: T[]; dark: boolean; measure: string
  select?: (group: T, title: string) => void
}) {
  const { i18n, b, action } = useBoardLabels(dark)
  const display = useFieldDisplay()
  const choices = options(field)
  const { kind, unit } = widget
  // Dashboard and card widgets share the authorized catalog already loaded by the workspace.
  const { data: objectColor } = useQuery({
    ...catalogQuery(useSubject(), i18n.locale), enabled: false,
    select: catalog => catalog.items.find(item => item.object === widget.object)?.color,
  })
  const series = colorAccent(objectColor) ?? 'var(--color-neutral-500)'
  const data = groups.map((group, index) => {
    const key = group.keys[0]
    const raw = group.values[0]
    const value = raw === null ? null : Number(raw)
    const label = key === null ? b('emptyValue') : display(field, { [field.attributes[0].key]: key }) || String(key)
    const choice = choices.find(option => option.key === key)
    // Preserve explicit category colors. Differentiate uncolored slices with tints of the source.
    const tint = kind === 'donut' && index % 5
      ? `color-mix(in oklab, ${series} ${100 - index % 5 * 14}%, var(--color-surface))` : series
    const fill = kind === 'line' ? series : colorAccent(choice?.color) ?? tint
    return { label, value, fill, text: quantity(raw, unit, i18n.locale, b('emptyValue')) }
  })
  const compact = new Intl.NumberFormat(i18n.locale, { notation: 'compact', maximumFractionDigits: 2 })
  const horizontal = kind === 'horizontal'
  const labelAxis = { ...axis, dataKey: 'label', type: 'category' as const, tickFormatter: (name: string) =>
    name.length > 12 ? name.slice(0, 11) + '…' : name }
  const valueAxis = { ...axis, type: 'number' as const, tickFormatter: (value: number) => compact.format(value) }
  const tooltip = <Tooltip isAnimationActive={false} cursor={{ fill: 'var(--color-elevated)' }}
    content={({ active, activeIndex }) => {
      const item = activeIndex != null ? data[Number(activeIndex)] : undefined
      return active && item ? <div className="max-w-56 rounded-md border border-divider bg-surface px-2 py-1 text-sm wrap-anywhere shadow-sm">
        <p>{item.label}</p>
        <strong className="tabular-nums">{item.text}</strong>
      </div> : null
    }} />
  const axes = <>
    <CartesianGrid stroke="var(--color-divider)" vertical={horizontal} horizontal={!horizontal} />
    <XAxis {...(horizontal ? valueAxis : labelAxis)} height={22} />
    <YAxis {...(horizontal ? labelAxis : valueAxis)} width={horizontal ? 86 : 56} />
    {tooltip}
  </>
  const open = (index: number) => {
    if (groups[index]) select?.(groups[index], data[index].label)
  }
  const unavailable = kind === 'donut' && data.some(entry => (entry.value ?? 0) < 0) ? b('negative') :
    kind === 'donut' && !data.some(entry => (entry.value ?? 0) > 0) ? b('noSlices') : undefined
  return <div className="flex h-full min-h-44 min-w-0 flex-col gap-1 text-sm">
    <p className="truncate text-muted">{measure}</p>
    {unavailable ? <p role="status" className="text-muted">{unavailable}</p> :
      <div className="min-h-24 min-w-0 flex-1">
        <ResponsiveContainer width="100%" height="100%">
          {kind === 'donut' ? <PieChart>
            <Pie nameKey="label" dataKey="value" data={data} innerRadius="57%" outerRadius="95%" stroke="var(--color-surface)"
              isAnimationActive={false} cursor={select ? "pointer" : "default"} onClick={(_, index) => open(index)} />
            {tooltip}
          </PieChart> : kind === 'line' ?
            <LineChart data={data} onClick={({ activeTooltipIndex }) => {
              if (activeTooltipIndex != null) open(Number(activeTooltipIndex))
            }}>
              {axes}
              <Line dataKey="value" stroke={series} strokeWidth={2} dot={{ r: 3 }}
                activeDot={{ r: 5, cursor: select ? 'pointer' : 'default' }} isAnimationActive={false} />
            </LineChart> :
            <BarChart data={data} layout={horizontal ? 'vertical' : 'horizontal'}>
              {axes}
              <Bar dataKey="value" isAnimationActive={false} maxBarSize={56} cursor={select ? "pointer" : "default"} onClick={(_, index) => open(index)} />
            </BarChart>}
        </ResponsiveContainer>
      </div>}
    <div role="group" aria-label={b('legend')} className="flex max-h-1/3 shrink-0 flex-wrap gap-1 overflow-y-auto">
      {data.map((item, index) => !select ?
        <span key={JSON.stringify(groups[index].keys)} className="inline-flex items-center gap-1 text-xs tabular-nums">
          <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: item.fill }} />
          {item.label} {item.text}
        </span> : <ButtonControl key={JSON.stringify(groups[index].keys)} onClick={() => open(index)}
        appearance={{ ...action, size: 'xs', fontSize: 'xs' }} label={`${item.label} ${item.text}`}
        leading={<span className="size-2.5 rounded-full" style={{ backgroundColor: item.fill }} />}
        className="h-auto! min-h-control-xs max-w-full text-start whitespace-normal! wrap-anywhere tabular-nums" />)}
    </div>
  </div>
}
