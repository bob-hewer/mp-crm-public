import { DragDropProvider, useDraggable, useDroppable } from '@dnd-kit/react'
import { Tabs } from '@base-ui/react/tabs'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { IconLayoutDashboard } from '@tabler/icons-react'
import { useCallback, useState } from 'react'
import { z } from 'zod'
import { request, RecordRequestError, type RecordProjection } from '../records'
import { ButtonControl } from '../ui/ActionControls'
import { Alert } from '../ui/feedback/Feedback'
import { feedbackLabels, describeIssue } from '../ui/feedback/messages'
import { FieldLayoutGroup, FieldSet } from '../ui/field-presentation'
import { MoreButton } from '../ui/MoreButton'
import { ViewTab, ViewTabList } from '../ui/ViewTabs'
import { RecordInput, type RecordInputProps } from './RecordInput'
import { quiet, type Screen, useLabels } from './runtime'
import { describeLayout, label, layoutFields, parseLayout, recordSchema, type Layout } from './schema'
import { LayoutDialog, type Location } from './LayoutDialog'
import { Activity } from './Activity'

type Props = Screen & Pick<RecordInputProps, 'onOpen' | 'onInvalid' | 'onChange' | 'revision'> & {
  row: RecordProjection; admin: boolean; expanded: boolean; version?: number; writable: boolean
  issues: RecordRequestError['issues']; editing: boolean; configure: (active: boolean) => void
}

const publication = z.object({
  revision: z.string(), version: z.int().positive(), fields: z.string().array(), content: z.unknown(),
})

// Only the absolutely positioned layer is a drag handle. Applying dnd-kit
// ARIA attributes to the host would disable its input outside layout mode.
function DragHandle({ name, caption }: { name: string; caption: string }) {
  const { ref: drag } = useDraggable({ id: name })
  const { ref: drop, isDropTarget } = useDroppable({ id: name })
  const mount = useCallback((element: HTMLDivElement | null) => { drag(element); drop(element) }, [drag, drop])
  return <div ref={mount} aria-label={caption} className={'absolute inset-0 cursor-default touch-none rounded-md ' +
    'hover:inset-ring hover:inset-ring-accent ' + (isDropTarget ? 'bg-accent/15' : '')} />
}

export function CardLayout(props: Props) {
  const { expanded, dark, schema, csrfToken, admin, editing, configure, row, version, writable, issues } = props
  const { t, action, i18n, problem } = useLabels(dark)
  const [active, switchTab] = useState(0)
  const [location, inspect] = useState<Location>()
  const [copy, change] = useState<{ layout: Layout; version: number }>()
  const client = useQueryClient()
  const key = expanded ? 'detail' : 'compact'
  const path = 'records/' + schema.object + '/layouts/' + key
  const queryKey = ['crm', 'layout', path, schema.revision]
  const current = useQuery({
    ...quiet, queryKey, refetchOnWindowFocus: !editing,
    queryFn: async ({ signal }) => {
      try {
        const { layout, schema: projection } = z.object({ layout: publication, schema: recordSchema })
          .parse(await request(path, { method: 'GET' }, signal))
        if (projection.object !== schema.object || layout.revision !== schema.revision ||
          projection.revision !== schema.revision) throw new RecordRequestError(409)
        return { version: layout.version, layout: parseLayout(layout.content, layout.fields, projection) }
      } catch (reason) {
        if (reason instanceof RecordRequestError && reason.status === 404) return { version: 0, layout: describeLayout(schema) }
        throw reason
      }
    },
  })
  function end() { inspect(undefined); configure(false); change(undefined) }
  const publish = useMutation({
    mutationFn: async (content: Layout) => {
      const fields = layoutFields(content)
      if (!copy || !parseLayout(content, fields, schema)) throw new Error('Invalid layout')
      const result = publication.parse(await request(path, {
        method: 'PUT', csrfToken, body: { fields, revision: schema.revision, version: copy.version, content },
      }))
      return { version: result.version, layout: parseLayout(result.content, result.fields, schema) }
    },
    onSuccess(data) { client.setQueryData(queryKey, data); end() },
  })
  if (current.isError) return <><Alert tone="error" dark={dark} title={problem(current.error)} />
    <ButtonControl appearance={action} label={t('retry')} onClick={() => void current.refetch()} /></>
  if (!current.data) return <p role="status">{t('loading')}</p>
  const layout = copy?.layout ?? current.data.layout ?? describeLayout(schema)
  const index = Math.min(active, layout.length - 1)
  const tab = layout[index]
  const labels = feedbackLabels(i18n.locale === 'ru' ? 'ru' : 'en')
  function renderField(name: string) {
    const field = schema.fields[name]
    if (!field || row.ruleStates?.[name]?.visible === false) return null
    const issue = issues.find(item => (!item.object || item.object === row.object) && (!item.id || item.id === row.id) &&
      (item.field === name || field.attributes.some(a => a.key === item.attribute)))
    return <div key={name} data-placement={name} className="relative min-w-0">
      <div inert={editing}>
      <RecordInput {...props} name={name} mode={version ? 'saved' : 'create'}
        field={writable || !version ? field : { ...field, update: false }} issue={issue && describeIssue(issue, labels)} />
      </div>
      {editing && <DragHandle name={name} caption={label(name, field)} />}
    </div>
  }
  return <div className="@container relative grid min-w-0 grid-cols-1 gap-1.25 p-1.25">
    {!current.data.layout && <Alert dark={dark} tone="warning" title={t('invalidLayout')} />}
    {admin && current.data.layout && <div className="absolute end-2 top-1.5 z-10 rounded-md bg-surface">
      {editing ? <MoreButton className="h-control-md w-7" aria-label={t('layoutOptions')} onClick={() => inspect({ tab: index, group: 0 })} /> :
        <ButtonControl label={t('layout')} appearance={action} iconOnly leading={<IconLayoutDashboard />}
          onClick={() => { publish.reset(); change({ layout, version: current.data.version }); configure(true) }} />}
    </div>}
    <DragDropProvider onDragEnd={({ canceled, operation: { source, target } }) => {
      if (!copy || canceled || !target || !source || source.id === target.id) return
      const next = structuredClone(copy.layout)
      for (const widget of next[index].groups) {
        widget.rows = widget.rows.map(keys => keys.map(name =>
          name === source.id ? String(target.id) : name === target.id ? String(source.id) : name))
      }
      change({ ...copy, layout: next })
    }}>
    <Tabs.Root value={String(index)} onValueChange={value => switchTab(Number(value))} className="min-w-0">
      <div className="pe-10">
        <ViewTabList variant="pill" dark={dark} label={t('tabs')}>
          {layout.map((item, i) => <ViewTab key={i} name={item.title || t(item.groups[0].widget === 'fields' ? 'details' : item.groups[0].widget)} value={String(i)} active={i === index} />)}
        </ViewTabList>
      </div>
      <Tabs.Panel value={String(index)} className="mt-1.25 grid grid-cols-1 items-start gap-1.25 @3xl:grid-cols-2">
        {tab.groups.map((group, g) => <section key={g} data-widget={group.widget}
          className={'relative min-w-0 rounded-lg border-card border-outline bg-surface p-1.25 ' +
            (group.width === 'full' ? 'col-span-full' : '') + (editing ? ' ring-control-border ring-1' : '')}>
          {editing && <MoreButton aria-label={t('widget') + ' ' + (g + 1)}
            className="absolute end-1 top-0 z-10 h-control-md w-6 rounded-md bg-surface!" onClick={() => inspect({ tab: index, group: g })} />}
          {(group.title || group.widget !== 'fields') && <h3 className="truncate p-2 text-sm font-semibold">
            {group.title || t(group.widget)}</h3>}
          {group.widget === 'fields' ?
            <FieldSet layout={group.style} usage="card" stretch>
              <FieldLayoutGroup labelWidth={group.labelWidth}>
                {group.rows.map((fields, r) => <div key={r} className="group/row relative w-full min-w-0">
                  <div className="grid min-w-0 grid-cols-1 items-start @lg:grid-flow-col @lg:auto-cols-fr @lg:grid-cols-none">{fields.map(renderField)}</div>
                  {editing && <MoreButton className="absolute start-0 top-0 z-10 h-control-md w-6 rounded-md bg-surface! opacity-50 hover:opacity-100"
                    aria-label={t('row') + ' ' + (r + 1) + ' ' + fields.map(key => label(key, schema.fields[key])).join(', ')}
                    onClick={() => inspect({ tab: index, group: g, row: r })} />}
                </div>)}
              </FieldLayoutGroup>
            </FieldSet> :
            <div inert={editing}>{version ? <Activity {...props} id={row.id} widget={group.widget} /> :
              <p className="p-2 text-sm text-muted">{t('saveFirst')}</p>}</div>}
        </section>)}
      </Tabs.Panel>
    </Tabs.Root>
    </DragDropProvider>
    {editing && copy && location && <LayoutDialog {...props} layout={layout} location={location}
      onApply={(layout, tab) => { change({ ...copy, layout }); switchTab(tab); inspect(undefined) }}
      onClose={() => inspect(undefined)} onDiscard={end} onPublish={layout => publish.mutate(layout)}
      busy={publish.isPending} error={publish.isError ? problem(publish.error) : undefined} />}
  </div>
}
