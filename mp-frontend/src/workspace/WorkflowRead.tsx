import { useState } from 'react'
import { z } from 'zod'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { Choice } from './BuilderFields'
import { Filter } from './Filter'
import { SortDialog } from './RecordListDialogs'
import { label, type CatalogItem, type Schema } from './schema'
import { BindingField, Entry, Multiple, ObjectChoice, useWorkflowLabels } from './WorkflowFields'
import { useWorkflowFields } from './WorkflowServiceFields'
import { WorkflowTargets } from './WorkflowTargets'
import type { Binding, Step } from './workflow-model'

export function RecordBinding({ dark, csrfToken, object, label, value, change, trash }: {
  dark: boolean; csrfToken: string; object?: string; label: string; value?: Binding; trash?: boolean
  change: (value: Binding, version?: number) => void
}) {
  return <BindingField dark={dark} label={label} kind="uuid" value={value} change={change}
    literal={object ? control => <WorkflowTargets key={object} control={control} dark={dark}
      csrfToken={csrfToken} object={object} multiple={false} trash={trash} disabled={false}
      value={value && 'literal' in value ? value.literal : undefined}
      change={([id], version) => change({ literal: id ?? '' }, version)} /> : undefined} />
}

type Query = NonNullable<Step['query']>
function ReadQuery({ dark, csrfToken, schema, value, change }: {
  dark: boolean; csrfToken: string; schema: Schema; value: Query; change: (next: Query) => void
}) {
  const { w, t, action } = useWorkflowLabels(dark)
  const [dialog, show] = useState<'filter' | 'sort'>()
  const close = () => show(undefined)
  return <>
    <Entry dark={dark} label={w('queryLimit')} value={value.limit?.toString() ?? ''} placeholder="50"
      change={text => { if (/^\d*$/.test(text)) change({ ...value, limit: text ? Number(text) : undefined }) }} />
    <Entry dark={dark} label={w('queryOffset')} value={value.offset?.toString() ?? ''} placeholder="0"
      change={text => { if (/^\d*$/.test(text)) change({ ...value, offset: text ? Number(text) : undefined }) }} />
    <div className="col-span-full! flex flex-wrap gap-2">
      <ButtonControl label={t('filter')} appearance={value.filter ? { ...action, variant: 'solid' } : action} aria-pressed={!!value.filter} onClick={() => show('filter')} />
      <ButtonControl label={t('sortOrder')} appearance={value.sort?.length ? { ...action, variant: 'solid' } : action} aria-pressed={!!value.sort?.length} onClick={() => show('sort')} />
    </div>
    {dialog === 'filter' && <Filter dark={dark} schema={schema} csrfToken={csrfToken} value={value.filter}
      onClose={close} onApply={filter => {
        change({ ...value, filter: filter && z.record(z.string(), z.json()).parse(filter) })
        close()
      }} />}
    {dialog === 'sort' && <SortDialog dark={dark} schema={schema} csrfToken={csrfToken} available={Object.keys(schema.fields)}
      order={value.sort} close={close} apply={sort => {
        change({ ...value, sort: sort?.length ? [...sort] : undefined })
        close()
      }} />}
  </>
}

export function WorkflowRead({ dark, csrfToken, items, node, edit }: {
  dark: boolean; csrfToken: string; items: CatalogItem[]; node: Step; edit: (patch: Partial<Step>) => void
}) {
  const { w, t, problem } = useWorkflowLabels(dark)
  const schema = useWorkflowFields(node.object || '')
  const fields = schema.data?.fields ?? {}
  const [alternate, store] = useState<Pick<Step, 'id' | 'query'>>({})
  return <>
    <ObjectChoice dark={dark} items={items} value={node.object ?? ''} change={object => {
      store({})
      edit({ object, fields: [], id: undefined, query: node.query && { limit: node.query.limit } })
    }} />
    <Choice dark={dark} label={w('readMode')} value={node.query ? 'readMany' : 'readById'}
      items={['readById', 'readMany']} display={w} change={mode => {
        store({ id: node.id, query: node.query })
        edit(mode === 'readMany' ? { query: alternate.query ?? { limit: 50 }, id: undefined } :
          { id: alternate.id, query: undefined })
      }} />
    {node.query ? schema.base && <ReadQuery dark={dark} csrfToken={csrfToken} schema={schema.base}
      value={node.query} change={query => edit({ query })} /> :
      node.object && <RecordBinding dark={dark} csrfToken={csrfToken} object={node.object} label={w('id')}
        value={node.id} change={id => edit({ id })} />}
    {schema.error && <Alert tone="error" dark={dark} title={problem(schema.error)} />}
    {node.object && <div className="col-span-full!">
      <Multiple dark={dark} label={w('fields')} items={Object.keys(fields)} value={node.fields ?? []}
        display={key => fields[key] ? label(key, fields[key]) : !schema.data && !schema.error ? t('loading') : w('unavailableField')}
        change={fields => edit({ fields })} />
    </div>}
  </>
}
