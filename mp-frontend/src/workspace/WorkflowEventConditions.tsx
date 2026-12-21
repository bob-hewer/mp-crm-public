import { IconPlus, IconTrash } from '@tabler/icons-react'
import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { Choice } from './BuilderFields'
import { Filter } from './Filter'
import { label, type CatalogItem, type Schema } from './schema'
import { inspectorGrid, Multiple, OptionalChoice, useWorkflowLabels } from './WorkflowFields'
import { maxEventConditions, splitTrigger, type Definition, type EventCondition } from './workflow-model'

export const events = ['create', 'read', 'update', 'delete', 'restore', 'relate', 'unrelate', 'purge']
export const taskEvents = ['task_assigned', 'task_rescheduled', 'task_completed', 'task_cancelled', 'task_reopened']

export function recordEvents(object: string, schema?: Schema) {
  if (object === 'Task') return [...events, ...taskEvents]
  return schema?.assigneeField ? [...events, 'assigned'] : events
}

type Trigger = NonNullable<Definition['trigger']>
type Context = { availableEvents?: string[]; dark: boolean; csrfToken: string; schema?: Schema; object: string; items: CatalogItem[] }

export function WorkflowEventConditions({ value, combined, change, ...context }: Context & {
  value: Trigger; combined: boolean; change: (next: Trigger) => void
}) {
  const { w, action } = useWorkflowLabels(context.dark)
  const { rows, sources } = splitTrigger(value)
  const { conditions, events } = value
  const replace = (conditions: EventCondition[]) => change({ ...sources, conditions })
  return <>
    {conditions && <p className="col-span-full! text-sm">{w('matchOnce')}</p>}
    {rows.map((condition, index) => {
      const controls = <ConditionFields key={index} {...context} value={condition} eventPicker={conditions ? 'single' : combined ? 'multiple' : undefined}
        change={next => conditions ? replace(rows.map((item, i) => i === index ? next : item)) : change({ ...sources, ...next })} />
      if (!conditions) return controls
      const title = w('condition') + ' ' + (index + 1)
      return <section key={index} aria-label={title} className="col-span-full! min-w-0">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-semibold">{title}</h3>
          {(combined || rows.length > 1) && <ButtonControl label={w('removeCondition') + ' ' + (index + 1)}
            appearance={{ ...action, variant: 'ghost', tone: 'danger' }} iconOnly leading={<IconTrash />}
            onClick={() => rows.length === 1 ? change(sources) : replace(rows.filter((_, i) => i !== index))} />}
        </div>
        <div className={inspectorGrid}>{controls}</div>
      </section>
    })}
    {rows.length < maxEventConditions && <ButtonControl label={w('addCondition')} leading={<IconPlus />} appearance={action}
      onClick={() => {
        const next = context.availableEvents?.length === 1 ? { events: context.availableEvents } : {}
        replace(!conditions && !events?.length ? [next] : [...rows, next])
      }} />}
  </>
}

function supportsBefore(events: string[]) {
  return events.length > 0 && events.every(key => !['create', 'read', 'restore', 'delete', 'purge'].includes(key))
}

function ConditionFields({ availableEvents, dark, csrfToken, schema, object, items, value, eventPicker, change }: Context & {
  value: EventCondition; eventPicker?: 'single' | 'multiple'; change: (next: EventCondition) => void
}) {
  const { w, action } = useWorkflowLabels(dark)
  const [editing, edit] = useState<'filter' | 'beforeFilter'>()
  const selected = value.events ?? []
  const choices = availableEvents ?? recordEvents(object, schema)
  const eventName = (key: string) => w(key === 'read' ? 'viewRecord' : key)
  const patch = (next: EventCondition) => change({ ...value, ...next })
  const fields = schema?.fields ?? {}
  const before = supportsBefore(selected)
  function select(events: string[]) {
    const criteria = events.length && !events.includes('purge')
    change({
      events,
      ...criteria && events.includes('update') ? { fields: value.fields, fieldMode: value.fieldMode } : {},
      ...criteria && events.some(key => ['relate', 'unrelate'].includes(key)) ? { relationKey: value.relationKey, targetKey: value.targetKey } : {},
      ...criteria ? { filter: value.filter } : {},
      ...supportsBefore(events) ? { beforeFilter: value.beforeFilter } : {},
    })
  }
  const afterTitle = w(before ? 'afterChange' : value.filter ? 'changeFilter' : 'filterRecords')
  return <>
    {eventPicker && (eventPicker === 'multiple' || selected.length > 1 ?
      <Multiple dark={dark} label={w('events')} items={choices} value={selected} change={select} display={eventName} /> :
      <Choice dark={dark} label={w('recordEvent')} items={choices} value={selected[0] ?? ''} display={eventName}
        change={event => select([event])} />)}
    {schema && selected.length > 0 && !selected.includes('purge') && <>
      {selected.includes('update') && <>
        <Multiple dark={dark} label={w('watchFields')} items={Object.keys(fields)} value={value.fields ?? []}
          description={value.fields?.length ? undefined : w('allChanges')}
          display={key => fields[key] ? label(key, fields[key]) : w('unavailableField')}
          change={fields => patch({ fields, fieldMode: fields.length ? value.fieldMode : undefined })} />
        {!!value.fields?.length && <Choice dark={dark} label={w('fieldMode')} items={['any', 'all']}
          value={value.fieldMode ?? 'any'} display={w} change={mode => patch({ fieldMode: mode === 'all' ? 'all' : 'any' })} />}
      </>}
      {selected.some(key => key === 'relate' || key === 'unrelate') && <>
        <OptionalChoice dark={dark} label={w('watchRelation')} value={value.relationKey ?? ''}
          items={Object.keys(fields).filter(key => fields[key].targets?.length)}
          display={key => fields[key] ? label(key, fields[key]) : w('unavailableField')}
          change={key => patch({ relationKey: key || undefined, targetKey: undefined })} />
        {value.relationKey && <OptionalChoice dark={dark} label={w('targetObject')} value={value.targetKey ?? ''}
          items={fields[value.relationKey]?.targets ?? []} display={key => items.find(item => item.object === key)?.label || w('unavailableObject')}
          change={key => patch({ targetKey: key || undefined })} />}
      </>}
      {before && <ButtonControl label={w('beforeChange')} appearance={value.beforeFilter ? { ...action, variant: 'soft' } : action}
        aria-pressed={!!value.beforeFilter} onClick={() => edit('beforeFilter')} />}
      <ButtonControl label={afterTitle} appearance={value.filter ? { ...action, variant: 'soft' } : action}
        aria-pressed={!!value.filter} onClick={() => edit('filter')} />
      {editing && <Filter dark={dark} csrfToken={csrfToken} value={value[editing]}
        title={editing === 'beforeFilter' ? w('beforeChange') : afterTitle}
        schema={editing === 'beforeFilter' ? { ...schema, maxHops: 0,
          fields: Object.fromEntries(Object.entries(fields).filter(([, field]) => !field.calculated)) } : schema}
        presets={editing === 'beforeFilter' ? [] : undefined}
        onClose={() => edit(undefined)} onApply={next => {
          patch({ [editing]: next && z.record(z.string(), z.json()).parse(next) })
          edit(undefined)
        }} />}
    </>}
  </>
}
