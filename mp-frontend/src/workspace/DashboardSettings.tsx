import { useQuery } from '@tanstack/react-query'
import { useContext, useState } from 'react'
import { z } from 'zod'
import { ButtonControl, dialogSecondary } from '../ui/ActionControls'
import { CalendarControl } from '../ui/CalendarControl'
import { CrmField } from '../ui/CrmField'
import { Modal } from '../ui/Modal'
import { MultiChoiceControl } from '../ui/MultiChoiceControl'
import { Alert } from '../ui/feedback/Feedback'
import { ShellLoading } from '../ui/shell/ShellLoading'
import { Choice, TextEntry, Toggle } from './BuilderFields'
import { MeasureSettings, SummarySettings } from './DashboardSummary'
import { Filter } from './Filter'
import { dimensions, titleKey } from './board-model'
import { localDateTime } from './field-display'
import { parseFilterTime } from './filter-model'
import { useInputLabels } from './input-labels'
import { PreferencesContext } from './preferences'
import { pipelineOperations, type CardAnalytics, type PipelineMetric, type WidgetSource } from './dashboard-source'
import { cardLinks, isChart, metricPipeline, qualifyPipeline, measureOptions, validSummary, widgetKinds, type Measure, type Summary, type Widget } from './dashboard-model'
import { schemaQuery, useLabels, useSubject } from './runtime'
import { fieldVisible, label, options as choices, type CatalogItem, type Schema } from './schema'

export function useDashboardLabels(dark: boolean) {
  const ui = useLabels(dark)
  return {
    ...ui,
    d: (key: string) => ui.i18n._('dashboard.' + key),
    primary: { ...ui.primary, size: 'md' } as const,
  }
}

export function TabSettings({ dark, title = '', close, accept }: {
  dark: boolean; title?: string; close: () => void; accept: (name: string) => void
}) {
  const { d, t, primary } = useDashboardLabels(dark)
  const [name, rename] = useState(title)
  return <Modal title={d(title ? 'rename' : 'addTab')} open onClose={close}>
    <form className="grid w-96 max-w-full gap-3 p-3" onSubmit={event => {
      event.preventDefault()
      if (name.trim() && name.length <= 200) accept(name.trim())
    }}>
      <TextEntry dark={dark} label={d('tabTitle')} value={name} change={rename} />
      <footer className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        <ButtonControl label={t('apply')} appearance={primary} type="submit" disabled={!name.trim() || name.length > 200} />
      </footer>
    </form>
  </Modal>
}

type EditorTarget =
  | { card?: undefined; widget?: Widget; accept: (value: Widget) => void }
  | { card: string; widget?: CardAnalytics; accept: (value: CardAnalytics) => void }

export function WidgetSettings(props: EditorTarget & {
  dark: boolean; csrfToken: string; items: CatalogItem[]; close: () => void
}) {
  const { dark, csrfToken, items, widget, close, card } = props
  const [relation, chooseRelation] = useState(card !== undefined ? props.widget?.currentRecord ? '$self' : props.widget?.relationField : undefined)
  const { d, t, input, primary, i18n, problem } = useDashboardLabels(dark)
  const [draft, setDraft] = useState<WidgetSource>(() => widget ?? {
    id: crypto.randomUUID(), title: '', kind: 'metric', object: items[0]?.object ?? '',
    op: 'count',
  })
  const [filtering, filter] = useState(false)
  const { kind, object, op = 'count' } = draft
  const chart = isChart(kind)
  const single = chart || kind === 'metric'
  const records = kind === 'list' || kind === 'table'
  const available = items.some(item => item.object === object)
  const source = useQuery({ ...schemaQuery(useSubject(), object, i18n.locale), enabled: available })
  const schema = available ? source.data : undefined
  const groups = schema ? dimensions(schema) : []
  const options = schema ? measureOptions(schema, chart) : []
  const columns = schema ? Object.keys(schema.fields).filter(key => fieldVisible(schema.fields[key], 'list')) : []
  const group = draft.group ?? groups[0]
  const measure: Measure = { op, field: op === 'count' ? undefined : draft.field, unit: draft.unit }
  const summary: Summary = draft.summary ?? { groupBy: draft.group ? [draft.group] : [], measures: [measure] }
  const name = schema && titleKey(schema)
  const fields = draft.fields ?? (name ? [name] : columns.slice(0, 1))
  const links = schema && card ? cardLinks(schema, card) : []
  if (object === card) links.unshift({ key: '$self', title: d('currentRecord') })
  const relationField = relation ?? links[0]?.key
  const history = single && draft.pipelineMetric ? qualifyPipeline(schema, draft.pipelineMetric) : undefined
  const pipeline = schema?.pipelines?.[0]
  const valid = schema && !source.isError && (!card || links.some(link => link.key === relationField)) && draft.title.trim() && draft.title.length <= 200 &&
    (!single || (history ? !!metricPipeline(schema, history) : validSummary(schema, { groupBy: chart ? [group] : [], measures: [measure] }, chart))) &&
    (kind !== 'summary' || validSummary(schema, summary)) &&
    (!records || fields.every(key => columns.includes(key)) && (kind === 'list' || fields.length > 0))
  function patch(changes: Partial<WidgetSource>) {
    if (changes.object && changes.object !== object) chooseRelation(undefined)
    setDraft({ ...draft, ...changes })
  }
  function apply() {
    if (!valid) return
    const source: WidgetSource = {
      id: draft.id, object, kind, title: draft.title.trim(),
      ...kind === 'metric' && draft.alignment && { alignment: draft.alignment },
      ...kind === 'metric' && draft.textColor && { textColor: draft.textColor },
      ...(history ? { pipelineMetric: history } : kind === 'summary' ? { summary } : { op: single ? op : 'count' }),
      ...chart && !history && { group },
      ...single && !history && measure.field && { field: measure.field }, ...records && { fields },
      ...single && !history && draft.unit?.trim() && { unit: draft.unit.trim() },
      ...draft.search?.trim() && { search: draft.search.trim() }, ...draft.filter && { filter: draft.filter },
    }
    if (props.card !== undefined) {
      if (relationField) props.accept(relationField === '$self' ? { ...source, currentRecord: true } : { ...source, relationField })
    } else {
      const { x = 0, y = 0, w = 4, h = kind === 'metric' ? 4 : 8, hideTitle } = props.widget ?? {}
      props.accept({ ...source, x, y, w, h, ...hideTitle !== undefined && { hideTitle } })
    }
  }
  const heading = d(widget ? 'editWidget' : 'addWidget')
  const display = (key: string) => schema && Object.hasOwn(schema.fields, key) ? label(key, schema.fields[key]) : key
  return <Modal title={heading} open onClose={close}>
    <div className="grid max-h-[85dvh] w-md max-w-full gap-3 overflow-auto p-3">
      <h2 className="font-semibold">{heading}</h2>
      <TextEntry dark={dark} label={d('widgetTitle')} value={draft.title} change={title => patch({ title })} />
      <Choice dark={dark} label={d('kind')} items={widgetKinds} display={key => ['table', 'list'].includes(key) ? t(key) : d(key)}
        value={kind} change={key => patch({ kind: widgetKinds.find(value => value === key) })} />
      <Choice dark={dark} label={d('object')} items={items.map(item => item.object)} value={object}
        display={key => items.find(item => item.object === key)?.label ?? key}
        change={object => patch({ object, group: undefined, summary: undefined, field: undefined, fields: undefined,
          unit: undefined, pipelineMetric: undefined, filter: undefined, search: undefined, op: 'count' })} />
      {!available || source.isError ? <>
        <Alert dark={dark} tone="warning" title={available ? problem(source.error) : t('denied')} />
        {available && <ButtonControl appearance={input} label={t('retry')} onClick={() => void source.refetch()} />}
      </> : !schema ? <ShellLoading>{t('loading')}</ShellLoading> : <>
        {card && (links.length ? <Choice dark={dark} label={t('analyticsRelation')} items={links.map(item => item.key)}
          value={relationField ?? ''} display={key => links.find(item => item.key === key)?.title ?? key}
          change={chooseRelation} /> : <Alert dark={dark} tone="warning" title={t('analyticsNoRelation')} />)}
        {single && (pipeline || history) && <Toggle dark={dark} label={d('pipelineHistory')} checked={!!history}
          change={checked => patch({ pipelineMetric: checked && pipeline ? {
            field: pipeline.field, ...pipeline.key && { pipeline: pipeline.key }, operation: 'transition_count',
          } : undefined })} />}
        {history && <HistorySettings dark={dark} schema={schema} metric={history}
          change={pipelineMetric => patch({ pipelineMetric })} />}
        {chart && !history && (groups.length ? <Choice dark={dark} label={d('group')} items={groups} value={group} display={display}
          change={group => patch({ group })} /> : <Alert dark={dark} tone="warning" title={d('noGroup')} />)}
        {single && !history && <MeasureSettings dark={dark} options={options} value={measure}
          change={({ op, field, unit }) => patch({ op, field, unit })} />}
        {kind === 'summary' && <SummarySettings dark={dark} schema={schema} value={summary} change={summary => patch({ summary })} />}
        {records && <CrmField standalone dark={dark} label={t('fields')} widthUnits="full" fieldType="multi_enum">
          {control => <MultiChoiceControl {...control} items={columns} itemLabels={Object.fromEntries(columns.map(key => [key, display(key)]))}
            value={fields} emptyLabel={t('fields')} removeLabel={t('remove')} onValueChange={fields => patch({ fields })} />}
        </CrmField>}
        <TextEntry dark={dark} label={t('search')} required={false} value={draft.search ?? ''} change={search => patch({ search })} />
        <ButtonControl label={t(draft.filter ? 'filterActive' : 'filter')} appearance={input} onClick={() => filter(true)} />
        {filtering && <Filter dark={dark} csrfToken={csrfToken} schema={schema} value={draft.filter} onClose={() => filter(false)}
          onApply={value => {
            patch({ filter: value && z.record(z.string(), z.json()).parse(value) })
            filter(false)
          }} />}
      </>}
      <footer className="flex justify-end gap-2">
        <ButtonControl label={t('cancel')} appearance={dialogSecondary(dark)} onClick={close} />
        <ButtonControl label={t('apply')} appearance={primary} disabled={!valid} onClick={apply} />
      </footer>
    </div>
  </Modal>
}

function HistorySettings({ schema, dark, metric, change }: {
  schema: Schema; dark: boolean; metric: PipelineMetric; change: (value: PipelineMetric) => void
}) {
  const { d, i18n } = useDashboardLabels(dark)
  const { timeZone } = useContext(PreferencesContext)
  const locale = i18n.locale === 'ru' ? 'ru' : 'en'
  const { t } = useInputLabels(locale)
  const pipelines = schema.pipelines ?? []
  const current = pipelines.find(p => p.key === (metric.pipeline ?? '') && p.field === metric.field)
  const stages = current && schema.fields[current.field] ? choices(schema.fields[current.field]) : []
  const { pipeline, field, stage, ...criteria } = metric
  return <>
    <Choice dark={dark} label={d('pipeline')} items={pipelines.map(p => p.key || '$default')}
      display={key => pipelines.find(p => (p.key || '$default') === key)?.label || (schema.fields[field] ? label(field, schema.fields[field]) : field)}
      value={pipeline || '$default'} change={key => {
        const selected = pipelines.find(p => (p.key || '$default') === key)
        if (selected) change({ ...criteria, field: selected.field, ...selected.key && { pipeline: selected.key } })
      }} />
    <Choice dark={dark} label={d('operation')} items={[...pipelineOperations]} value={metric.operation} display={d}
      change={key => {
        const operation = pipelineOperations.find(item => item === key)
        if (operation) change({ ...metric, operation })
      }} />
    {current && <Choice dark={dark} label={d('stage')} items={['$all', ...current.stages]} value={stage ?? '$all'}
      display={key => key === '$all' ? d('allStages') : stages.find(option => option.key === key)?.label ?? key}
      change={stage => change({ ...criteria, field, ...pipeline && { pipeline }, ...stage !== '$all' && { stage } })} />}
    {(['from', 'to'] as const).map(key => {
      const current = metric[key] ?? ''
      return <CrmField key={key} standalone dark={dark} label={d(key)} widthUnits="full" fieldType="datetime">
        {control => <CalendarControl {...control} kind="datetime" locale={locale} t={t} clearLabel={t('clear')}
          value={z.iso.datetime({ offset: true }).safeParse(current).success ? localDateTime(current, timeZone) : current}
          onValueChange={text => {
            const next = { ...metric }
            if (text) next[key] = parseFilterTime(text, timeZone)
            else delete next[key]
            change(next)
          }} />}
      </CrmField>
    })}
    {!metricPipeline(schema, metric) && <Alert dark={dark} tone="warning" title={d('invalidHistory')} />}
  </>
}
