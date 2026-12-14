import { useMutation, useQuery } from '@tanstack/react-query'
import { IconColumns, IconFilter, IconSearch } from '@tabler/icons-react'
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { z } from 'zod'
import type { LiveQuery, LiveRecords } from '../record-live'
import { request, type RecordRow } from '../records'
import { ButtonControl, InputControl } from '../ui/ActionControls'
import { SelectControl } from '../ui/ChoiceControls'
import { CheckboxControl } from '../ui/ValueControls'
import { ActionMenu } from '../ui/ActionMenu'
import { Alert, MessageDialog } from '../ui/feedback/Feedback'
import { LiveRecordTable } from '../ui/records/LiveRecordTable'
import { Modal } from '../ui/Modal'
import { describeLayout, display, label, layoutFields, type CatalogItem } from './schema'
import { quiet, type Screen, useLabels } from './runtime'
import { Choice, TextEntry } from './BuilderFields'
import { Filter } from './Filter'
import { Bulk } from './Bulk'
import { Board, canBoard, Analytics } from './Boards'
import { dimensions } from './board-model'
import { canCalendar } from './calendar-model'
import { Exchange } from './Exchange'

const Calendar = lazy(async () => ({ default: (await import('./Calendar')).Calendar }))

const view = z.object({
  id: z.guid(), name: z.string(), version: z.int(), editable: z.boolean(), scope: z.enum(['personal', 'shared']),
  columns: z.array(z.object({ field: z.string(), hidden: z.boolean().optional() })).optional(),
  sort: z.array(z.object({ field: z.string(), desc: z.boolean().optional() })).optional(),
  filter: z.record(z.string(), z.json()).optional(),
})
const views = z.object({
  items: view.array(), canCreatePersonal: z.boolean(), canCreateShared: z.boolean(),
  preferences: z.object({ version: z.int(), favorites: z.guid().array(), defaultId: z.guid().optional() }),
})
type Mode = 'table' | 'calendar' | 'board' | 'analytics'
type Props = Screen & { item: CatalogItem; open: (id: string) => void; refresh: () => void }

export function RecordList(props: Props) {
  const { item, dark } = props
  const { t, input, action, problem } = useLabels(dark)
  const [mode, setMode] = useState<Mode>('table')
  const modes: Mode[] = ['table']
  if (canBoard(props.schema)) modes.push('board')
  if (canCalendar(props.schema)) modes.push('calendar')
  if (dimensions(props.schema).length) modes.push('analytics')
  const [picked, setPicked] = useState<string>()
  const result = useQuery({
    ...quiet, queryKey: ['crm', 'views', item.object],
    queryFn: async ({ signal }) => views.parse(await request('records/' + item.object + '/views', { method: 'GET' }, signal)),
  })
  const [remove, confirmRemove] = useState<z.infer<typeof view>>()
  const adjust = useMutation({
    mutationFn: async (change: { remove: z.infer<typeof view> } | { preferences: z.infer<typeof views>['preferences'] }) => {
      const path = 'records/' + item.object + '/views/'
      if ('remove' in change) {
        const { id, version } = change.remove
        await request(path + id + '?version=' + version, { method: 'DELETE', csrfToken: props.csrfToken })
      } else {
        await request(path + 'preferences', { method: 'PUT', csrfToken: props.csrfToken, body: change.preferences })
      }
    },
    onSettled: async (_, error, change) => {
      confirmRemove(undefined)
      if (!error && 'remove' in change) setPicked('')
      await result.refetch()
    },
  })
  const list = result.data
  if (result.isError) return <><Alert tone="error" dark={dark} title={problem(result.error)} />
    <ButtonControl label={t('retry')} appearance={action} onClick={() => void result.refetch()} /></>
  if (!list) return <p role="status">{t('loading')}</p>
  const id = picked ?? list.preferences.defaultId ?? ''
  const selected = list.items.find(item => item.id === id)
  const { preferences } = list
  const { favorites, defaultId } = preferences
  const starred = favorites.includes(id)
  const busy = adjust.isPending || result.isFetching
  const ids = list.items.map(item => item.id)
  const ordered = [...favorites.filter(key => ids.includes(key)), ...ids.filter(key => !favorites.includes(key))]
  const picker = list.items.length || id ? <>
    <SelectControl label={t('view')} appearance={input} emptyLabel={t('all')} width="auto"
      items={['', ...ordered]} value={id} onValueChange={value => setPicked(value ?? '')}
      itemLabels={Object.fromEntries([['', t('all')], ...list.items.map(item =>
        [item.id, (favorites.includes(item.id) ? '★ ' : '') + item.name])])} />
    {selected && <ActionMenu label={t('viewOptions')} appearance={action} items={[
      { id: 'star', label: t(starred ? 'unstarView' : 'starView'), disabled: busy, onClick: () =>
        adjust.mutate({ preferences: { ...preferences, favorites: starred ? favorites.filter(key => key !== id) : [...favorites, id] } }) },
      { id: 'default', label: t(defaultId === id ? 'unsetDefault' : 'makeDefault'), disabled: busy, onClick: () =>
        adjust.mutate({ preferences: { ...preferences, defaultId: defaultId === id ? undefined : id } }) },
      ...selected.editable ? [{ id: 'delete', label: t('deleteView'), disabled: busy, onClick: () => confirmRemove(selected) }] : [],
    ]} />}
  </> : null
  return <>
    {modes.length > 1 && <div className="flex items-center gap-1 border-b border-divider bg-surface px-2 py-1">
      {modes.map(key => <ButtonControl key={key} label={t(key)} aria-pressed={mode === key}
        appearance={mode === key ? { ...action, variant: 'soft', tone: 'accent' } : action} onClick={() => setMode(key)} />)}
    </div>}
    {remove && <MessageDialog open dark={dark} tone="warning" size="md" title={t('deleteView')} description={remove.name}
      onClose={() => { if (!adjust.isPending) confirmRemove(undefined) }} cancelLabel={t('cancel')}
      confirm={{ label: t('deleteView'), onClick: () => { if (!adjust.isPending) adjust.mutate({ remove }) } }} />}
    {adjust.isError && <Alert dark={dark} tone="error" title={problem(adjust.error)} />}
    {mode === 'calendar' ? <Suspense fallback={<p role="status">{t('loading')}</p>}>
      <Calendar {...props} />
    </Suspense> : id && !selected ? <>{picker}<Alert tone="warning" dark={dark} title={t('missingView')} /></> :
    <Selection {...props} mode={mode} key={id + ':' + selected?.version} selected={selected} picker={picker}
      shared={list.canCreateShared} save={list.canCreatePersonal ? async id => { await result.refetch(); setPicked(id) } : undefined} />}
  </>
}

function Selection(props: Props & {
  mode: Mode; shared: boolean; selected?: z.infer<typeof view>; picker: React.ReactNode; save?: (id: string) => Promise<void>
}) {
  const { csrfToken, schema, item, dark, selected, picker, open, refresh, save } = props
  const { t, input, action, primary, problem } = useLabels(dark)
  const [status, setStatus] = useState<LiveRecords['status']>('connecting')
  const [total, setTotal] = useState<number>()
  const [order, setOrder] = useState<LiveQuery['sort']>(selected?.sort)
  const [search, setSearch] = useState('')
  const [term, setTerm] = useState('')
  const [filter, setFilter] = useState<object | undefined>(selected?.filter)
  const [dialog, show] = useState<'columns' | 'filter' | 'save'>()
  const [name, setName] = useState('')
  const [scope, setScope] = useState('personal')
  const [generation, reload] = useState(0)
  const available = useMemo(() => layoutFields(describeLayout(schema)), [schema])
  const [fields, choose] = useState(() => selected?.columns?.filter(c => !c.hidden).map(c => c.field) ?? available)
  const [pending, setPending] = useState(fields)
  const [height, resize] = useState(0)
  const area = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => resize(Math.floor(entry.contentRect.height)))
    if (area.current) observer.observe(area.current)
    return () => observer.disconnect()
  }, [props.mode])
  useEffect(() => {
    const timer = setTimeout(() => setTerm(search.trim()), 280)
    return () => clearTimeout(timer)
  }, [search])
  const columns = useMemo(() => fields.filter(key => Object.hasOwn(schema.fields, key)).map(id => {
    const field = schema.fields[id]
    return { id, header: label(id, field), accessorFn: (row: RecordRow) => display(field, row.values, id),
      sortAttribute: field.attributes.find(attr => attr.sortable)?.key }
  }), [fields, schema])
  const saveView = useMutation({
    mutationFn: async () => view.parse(await request('records/' + item.object + '/views', {
      method: 'POST', csrfToken, body: { name: name.trim(), scope, sort: order, filter,
        columns: fields.map(field => ({ field })) },
    })),
    onSuccess: async result => { await save?.(result.id); show(undefined) },
  })
  const criteria = { search: term || undefined, filter }
  const failed = ['revoked', 'invalid', 'resync'].includes(status)
  return <>
    <div className="flex flex-wrap items-center gap-2 bg-surface px-3 py-2">
      {picker}
      <div className="min-w-32 flex-1">
        <InputControl label={t('search')} placeholder={t('search')} leading={<IconSearch />} appearance={input}
          value={search} onValueChange={setSearch} clear={{ label: t('clear'), onClear: () => setSearch('') }} />
      </div>
      {props.mode === 'table' && status === 'ready' && <span className="text-sm text-muted">{total}</span>}
      <ButtonControl label={filter ? t('filterActive') : t('filter')} leading={<IconFilter />}
        appearance={filter ? primary : action} onClick={() => show('filter')} />
      {props.mode === 'table' && <ButtonControl iconOnly label={t('columns')} leading={<IconColumns />} appearance={action}
        onClick={() => { setPending(fields); show('columns') }} />}
      {props.mode === 'table' && save && <ButtonControl label={t('saveView')} appearance={action} disabled={!!search || !columns.length}
        onClick={() => { saveView.reset(); setScope('personal'); show('save') }} />}
      {props.mode === 'table' && <Exchange {...props} criteria={criteria} fields={fields} />}
      {props.mode === 'table' && status === 'ready' && term === search.trim() && <Bulk {...props} criteria={criteria} />}
    </div>
    {dialog === 'filter' && <Filter {...props} value={filter} onApply={value => { setFilter(value); show(undefined) }} onClose={() => show(undefined)} />}
    {dialog === 'columns' && <Modal open onClose={() => show(undefined)} title={t('columns')}>
      <div className="grid w-96 max-w-full gap-2 p-3">
        <h2 className="font-semibold">{t('columns')}</h2>
        {available.map(key => <CheckboxControl key={key} appearance={{ ...input, variant: 'ghost' }} label={label(key, schema.fields[key])}
          checked={pending.includes(key)} onCheckedChange={value => setPending(value ? [...pending, key] : pending.filter(k => key !== k))} />)}
        <ButtonControl label={t('apply')} appearance={{ ...primary, size: 'md' }} disabled={!pending.length}
          onClick={() => { choose(pending); show(undefined) }} />
        <ButtonControl label={t('cancel')} appearance={input} onClick={() => show(undefined)} />
      </div>
    </Modal>}
    {dialog === 'save' && <Modal open onClose={() => show(undefined)} title={t('saveView')}>
      <div className="grid w-96 max-w-full gap-3 p-3">
        <TextEntry dark={dark} label={t('viewName')} value={name} change={setName} />
        {props.shared && <Choice dark={dark} label={t('visibility')} items={['personal', 'shared']}
          value={scope} display={key => t(key + 'View')} change={setScope} />}
        {saveView.isError && <Alert tone="error" dark={dark} title={problem(saveView.error)} />}
        <ButtonControl label={t('saveView')} disabled={!name.trim() || saveView.isPending} appearance={{ ...primary, size: 'md' }}
          onClick={() => saveView.mutate()} />
        <ButtonControl label={t('cancel')} appearance={input} onClick={() => show(undefined)} />
      </div>
    </Modal>}
    {props.mode === 'board' ? <Board {...props} criteria={criteria} /> :
      props.mode === 'analytics' ? <Analytics {...props} criteria={criteria} /> : <>
    {failed && <div className="flex items-center gap-2"><Alert tone="warning" dark={dark} title={status === 'revoked' ? t('denied') : t('error')} />
      <ButtonControl label={t('reload')} appearance={action} onClick={() => { refresh(); reload(n => n + 1) }} /></div>}
    {status === 'reconnecting' && <Alert tone="warning" dark={dark} title={t('reconnect')} />}
    <div className="flex min-h-0 flex-1 flex-col" ref={area}>
      {!columns.length ? <p className="m-auto">{t('noFields')}</p> : height > 0 && <LiveRecordTable
        key={JSON.stringify([fields, generation])} object={schema.object} csrfToken={csrfToken} label={item.label || item.object}
        emptyLabel={t('empty')} query={criteria} columns={columns} initialSort={order} onOrderChange={setOrder}
        viewport={{ height, columnWidth: 216 }} onRowOpen={row => open(row.id)} onStatusChange={setStatus}
        onTotalChange={setTotal} onReset={reason => { if (reason === 'revoked' || reason === 'resync') refresh() }} />}
    </div>
    </>}
  </>
}
