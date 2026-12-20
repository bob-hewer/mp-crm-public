import { useContext, useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { CalendarControl } from '../ui/CalendarControl'
import { CrmField } from '../ui/CrmField'
import { NumberControl } from '../ui/ValueControls'
import { CardSection } from '../ui/card/CardSection'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { LaunchButton } from './WorkflowButton'
import { WorkflowEventConditions, recordEvents, taskEvents, events } from './WorkflowEventConditions'
import {
  Entry, inspectorGrid, Multiple, ObjectChoice, OptionalChoice, ParameterFields, Toggle,
  useObjectFields, useWorkflowCatalog, useWorkflowLabels, type Editable,
} from './WorkflowFields'
import { WorkflowIntegration } from './WorkflowIntegration'
import { localDateTime } from './field-display'
import { parseFilterTime } from './filter-model'
import { useInputLabels } from './input-labels'
import { PreferencesContext, zones } from './preferences'
import { label, type CatalogItem } from './schema'
import { buttonSchema, scopes, splitTrigger, type Definition, type WorkflowButton } from './workflow-model'

function ButtonSettings({ dark, fallback, value, change, expanded }: Editable<WorkflowButton> & {
  dark: boolean; fallback: string; expanded?: boolean
}) {
  const { w } = useWorkflowLabels(dark)
  const set = (patch: WorkflowButton) => change({ ...value, ...patch })
  const variants = buttonSchema.shape.variant.unwrap()
  const icons = buttonSchema.shape.icon.unwrap()
  const colors = buttonSchema.shape.color.unwrap()
  return <CardSection title={w('appearance')} dark={dark} expanded={expanded}>
    <div className="@container/button grid min-w-0 gap-2.5 pt-1.25">
      <Entry dark={dark} label={w('buttonLabel')} value={value.label ?? ''} change={label => set({ label: label || undefined })} />
      <div className="grid gap-2.5 @min-[480px]/button:grid-cols-2">
        <Choice dark={dark} label={w('icon')} items={icons.options} display={key => w('icon.' + key)}
          value={value.icon ?? 'bolt'} change={key => set({ icon: icons.parse(key) })} />
        <Choice dark={dark} label={w('color')} items={colors.options} display={key => w('color.' + key)}
          value={value.color ?? 'blue'} change={key => set({ color: colors.parse(key) })} />
      </div>
      <Choice dark={dark} label={w('variant')} items={variants.options} display={key => w(key === 'link' ? 'linkStyle' : key)}
        value={value.variant ?? 'outline'} change={key => set({ variant: variants.parse(key) })} />
      <Toggle dark={dark} label={w('iconOnly')} value={!!value.iconOnly} change={iconOnly => set({ iconOnly })} />
      <CrmField standalone dark={dark} fieldType="integer" widthUnits="full" label={w('position')}>
        {control => <NumberControl {...control} min={-100} max={100} value={value.position ?? 0}
          decrease={w('decrease')} increase={w('increase')} onValueChange={position => set({ position: position ?? 0 })} />}
      </CrmField>
      <div className="flex items-center justify-between gap-2">
        <span className="text-sm text-muted">{w('preview')}</span>
        <LaunchButton dark={dark} button={value} label={fallback} disabled />
      </div>
    </div>
  </CardSection>
}

function Compensation({ dark, current, value, change }: Editable<string> & { dark: boolean; current: string }) {
  const { w, action, problem, t } = useWorkflowLabels(dark)
  const list = useWorkflowCatalog()
  const candidates = list.data?.pages.flatMap(page => page.items).filter(item =>
    item.key !== current && item.published && item.publishedScope === 'object' && !item.hasPublishedInputs) ?? []
  return <div className="grid gap-1">
    <OptionalChoice dark={dark} label={w('compensate')} value={value} change={change}
      items={candidates.map(item => item.key)} display={key => {
        const match = candidates.find(row => row.key === key)
        return match?.publishedLabel || match?.label || (list.isFetching ? t('loading') : w('unavailableProcess'))
      }} />
    {list.error && <Alert tone="error" dark={dark} title={problem(list.error)} />}
    {(list.hasNextPage || list.error) && <ButtonControl label={list.error ? t('retry') : w('more')} appearance={action}
      disabled={list.isFetching} onClick={() => list.error ? void list.refetch() : void list.fetchNextPage()} />}
  </div>
}

export function WorkflowTriggerSettings({ dark, csrfToken, items, current, canRead, value: d, change, actionsOnly, editAction = true, source, selectSource }: Editable<Definition> & {
  dark: boolean; csrfToken: string; items: CatalogItem[]; current: string; canRead: boolean; actionsOnly?: boolean; editAction?: boolean; source: string; selectSource: (kind: string) => void
}) {
  const { w, problem } = useWorkflowLabels(dark)
  const { t, locale } = useInputLabels()
  const { timeZone } = useContext(PreferencesContext)
  const tr = d.trigger ?? {}
  const [schedule, setSchedule] = useState(tr.startAt ? 'calendarSchedule' : 'cronSchedule')
  const combined = source === 'combined'
  const keepAction = !editAction && !!d.placements?.length
  const manual = actionsOnly || combined || source === 'action'
  const byDate = !actionsOnly && (combined && d.scope === 'record' || source === 'dateField')
  const watch = !actionsOnly && (!!tr.events?.length || !!tr.conditions?.length || combined && d.scope === 'record')
  const schema = useObjectFields(watch || byDate || !actionsOnly && canRead ? d.object : '')
  const fields = schema.data?.fields ?? {}
  const dates = Object.keys(fields).filter(key => ['date', 'datetime'].includes(fields[key].type))
  const edit = (patch: Partial<Definition>) => change({ ...d, ...patch })
  const trigger = (patch: Definition['trigger']) => edit({ trigger: { ...tr, ...patch } })
  const eventName = (key: string) => w(key === 'read' ? 'viewRecord' : key)
  const availableEvents = recordEvents(d.object, schema.data)
  function select(kind: string) {
    selectSource(kind)
    if (kind === 'combined') return
    if (kind === 'schedule') setSchedule('cronSchedule')
    const event = availableEvents.includes(kind)
    const record = event || kind === 'conditions' || kind === 'pipeline' || kind === 'dateField'
    const nextTrigger: Definition['trigger'] =
      event ? { events: [kind] } :
      kind === 'conditions' ? { conditions: splitTrigger(tr).rows } :
      kind === 'pipeline' ? { pipeline: true } :
      kind === 'dateField' ? { dateField: tr.dateField } :
      kind === 'schedule' ? { cron: tr.cron, zone: tr.zone } :
      kind === 'webhook' ? { webhookKey: tr.webhookKey } : undefined
    edit({
      scope: record ? 'record' : kind === 'action' || kind === 'webhook' ? d.scope || 'object' : 'object',
      placements: kind === 'action' ? d.placements?.length ? d.placements : ['button'] : undefined,
      trigger: nextTrigger,
    })
  }
  return <div className={actionsOnly ? 'grid min-w-0 gap-2' : inspectorGrid}>
    <div className="col-span-full!">
      <Entry dark={dark} label={w('label')} required value={d.label} change={label => edit({ label })} />
    </div>
    {!actionsOnly && !keepAction && <Choice dark={dark} label={w('triggerType')} value={source} change={select} display={eventName}
      items={[...editAction ? ['action'] : [], 'subworkflow', ...availableEvents, 'conditions', 'pipeline', 'webhook', 'schedule', 'dateField', 'combined']} />}
    <fieldset className="contents" disabled={keepAction}>
      <ObjectChoice dark={dark} items={items} value={d.object} change={object => {
        if (!actionsOnly && (source === 'assigned' || taskEvents.includes(source) && object !== 'Task')) selectSource('combined')
        edit({ object, trigger: actionsOnly || !d.trigger ? d.trigger :
          { ...tr, dateField: undefined, offsetSeconds: undefined, fields: undefined, fieldMode: undefined,
            relationKey: undefined, targetKey: undefined, filter: undefined, beforeFilter: undefined,
            events: tr.events?.filter(key => events.includes(key)),
            conditions: tr.conditions?.map(c => ({ events: c.events?.filter(key => events.includes(key)) })) } })
      }} />
      {(manual || source === 'webhook') &&
        <Choice dark={dark} label={w('scope')} items={scopes} display={w} value={d.scope}
          change={scope => edit({ scope: scopes.find(key => key === scope)!, trigger: actionsOnly ? d.trigger : { webhookKey: tr.webhookKey } })} />}
    </fieldset>
    {manual && (editAction || keepAction) && <fieldset className="contents" disabled={keepAction}>
      <Multiple dark={dark} label={w('placements')} items={['button', 'api']} value={d.placements ?? []}
        change={placements => edit({ placements })} display={w} />
      {d.placements?.includes('button') && <div className="col-span-full!">
        <ButtonSettings dark={dark} value={d.button ?? {}} expanded={!!actionsOnly}
          fallback={d.label || w('launch')} change={button => edit({ button })} />
      </div>}
    </fieldset>}
    {!actionsOnly && <>
      {combined && d.scope === 'record' &&
        <Toggle dark={dark} label={w('pipeline')} value={!!tr.pipeline} change={pipeline => trigger({ pipeline })} />}
      {(watch || byDate) && schema.error && <Alert tone="error" dark={dark} title={problem(schema.error)} />}
      {watch && <WorkflowEventConditions dark={dark} csrfToken={csrfToken} items={items} schema={schema.data}
        object={d.object} value={tr} combined={combined} change={next => {
          if (!combined && next.conditions?.length) selectSource('conditions')
          edit({ trigger: next })
        }} />}
      {byDate && <>
        <OptionalChoice dark={dark} label={w('dateField')} value={tr.dateField ?? ''} items={dates}
          display={key => fields[key] ? label(key, fields[key]) : w('unavailableField')} change={key => trigger({ dateField: key || undefined,
            ...key ? {} : { zone: undefined, offsetSeconds: undefined } })} />
        {tr.dateField && <CrmField dark={dark} standalone widthUnits="full" fieldType="integer" label={w('offsetSeconds')}>
          {control => <NumberControl {...control} min={-31536000} max={31536000} value={tr.offsetSeconds ?? 0}
            decrease={w('decrease')} increase={w('increase')} onValueChange={n => trigger({ offsetSeconds: n || undefined })} />}
        </CrmField>}
      </>}
      {(source === 'schedule' || combined && d.scope === 'object') && <>
        <Choice dark={dark} label={w('scheduleKind')} display={w} items={['cronSchedule', 'calendarSchedule']}
          value={schedule} change={mode => {
            setSchedule(mode)
            trigger({ cron: undefined, zone: undefined, startAt: undefined, intervalSeconds: undefined })
          }} />
        {schedule === 'cronSchedule' ? <Entry dark={dark} label={w('cron')} description={w('cronHelp')} value={tr.cron ?? ''}
          change={cron => trigger({ cron: cron || undefined, zone: cron ? tr.zone || 'UTC' : undefined })} /> : <>
          <CrmField dark={dark} standalone widthUnits="full" fieldType="datetime" label={w('firstRun')}>
            {control => <CalendarControl {...control} kind="datetime" locale={locale} t={t} clearLabel={t('clear')}
              value={tr.startAt && z.iso.datetime({ offset: true }).safeParse(tr.startAt).success
                ? localDateTime(tr.startAt, timeZone) : tr.startAt ?? ''}
              onValueChange={next => trigger({ startAt: next ? parseFilterTime(next, timeZone) : undefined })} />}
          </CrmField>
          <Entry dark={dark} label={w('period')} value={tr.intervalSeconds?.toString() ?? ''}
            change={s => { if (/^\d*$/.test(s)) trigger({ intervalSeconds: s ? Number(s) : undefined }) }} />
        </>}
      </>}
      {(tr.dateField || tr.cron) && <Choice dark={dark} label={w('zone')} value={tr.zone || 'UTC'}
        items={tr.zone && !zones.includes(tr.zone) ? [tr.zone, ...zones] : zones} change={zone => trigger({ zone })} />}
      {(combined || source === 'webhook') && <WorkflowIntegration dark={dark} value={tr.webhookKey}
        change={webhookKey => trigger({ webhookKey })} />}
      <Toggle dark={dark} label={w('suppress')} value={!!d.suppressTriggers}
        change={suppressTriggers => edit({ suppressTriggers })} />
      {canRead && <Compensation dark={dark} current={current} value={d.compensation ?? ''}
        change={key => edit({ compensation: key || undefined })} />}
    </>}
    <h3 className="col-span-full! mt-1 text-sm font-semibold">{w('parameters')}</h3>
    <fieldset className="col-span-full! min-w-0" disabled={keepAction}>
      <ParameterFields dark={dark} objects={items} value={d.parameters ?? {}} change={parameters => edit({ parameters })} />
    </fieldset>
  </div>
}
