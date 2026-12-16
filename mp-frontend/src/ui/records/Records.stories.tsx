import { Tabs } from '@base-ui/react/tabs'
import { setupI18n } from '@lingui/core'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { IconCalendar, IconLayoutGrid, IconLayoutKanban, IconList, IconSearch, IconTable, IconX } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import en from '../../../resources/i18n/en/record-views.json'
import ru from '../../../resources/i18n/ru/record-views.json'
import { ButtonControl, InputControl } from '../ActionControls'
import { ActionMenu } from '../ActionMenu'
import { MoreButton } from '../MoreButton'
import { SelectControl } from '../ChoiceControls'
import { CoverFormatControl, type CoverFormat } from '../CoverFormat'
import { ControlAvatar } from '../ControlAvatar'
import { Modal } from '../Modal'
import { Showcase } from '../Showcase'
import { Tag } from '../Tag'
import { CheckboxControl, SwitchControl } from '../ValueControls'
import { buttonTone } from '../button-preview'
import { CardTags, type CardTag } from '../card/CardTags'
import { PriorityTag, type Priority } from '../card/CardPriority'
import { frameLabels } from '../card/card-frame-labels'
import { defaultAppearance } from '../control-appearance'
import { textClasses } from '../typography'
import { RecordBoard } from './RecordBoard'
import { OrderArtwork } from './OrderArtwork'
import { GalleryCard, RecordCard, RecordDetails, RecordGrid } from './RecordCard'
import { RecordLine, lineLayouts, type LineLayout } from './RecordLine'
import { RecordList } from './RecordList'
import { moveVisibleRecord } from './SortableRecords'
import { RecordTable, RecordTitleLink, tablePageSize, type RecordColumns } from './RecordTable'

const messages = { en, ru: ru satisfies typeof en }
const stages = { received: 'blue', active: 'violet', review: 'amber', done: 'emerald' } as const
const tags = { music: 'violet', studio: 'blue', voice: 'teal', live: 'rose', cinema: 'amber' } as const
const owners = { ownerA: 'text-blue-500', ownerB: 'text-violet-500', ownerC: 'text-rose-500', ownerD: 'text-teal-500' }
const views = { table: IconTable, list: IconList, kanban: IconLayoutKanban, gallery: IconLayoutGrid }
type View = keyof typeof views
const groupOptions = ['ungrouped', 'stage', 'client', 'owner'] as const
const imageModes = ['cover', 'avatar'] as const
type GroupOption = typeof groupOptions[number]
type Props = { view?: View; virtual?: boolean; completion?: boolean }
type Stage = keyof typeof stages
type Message = keyof typeof en
type Translate = (key: Message) => string
const stageKeys = Object.keys(stages) as Stage[]
const viewKeys = Object.keys(views) as View[]
const pageSizes = ['25', '50', '100', '200']
const compactPageSizes = ['10', ...pageSizes]

function pageNumbers(current: number, last: number) {
  // Keep the ends reachable, showing a single missing neighbour instead of an ellipsis.
  const first = last <= 7 || current <= 4 ? 1 : Math.min(current - 1, last - 2)
  const end = last <= 7 || current >= last - 3 ? last : Math.max(3, current + 1)
  return [
    ...(first > 1 ? [1, null] : []),
    ...Array.from({ length: end - first + 1 }, (_, index) => first + index),
    ...(end < last ? [null, last] : []),
  ]
}

// Stable keys keep local edits independent of the language and active view.
const orders = [
  ['2048', 'album', 'clientA', 'ownerA', '2026-12-22', 245000, 'active', 'high', ['music', 'studio']],
  ['2047', 'podcast', 'clientC', 'ownerB', '2026-12-19', 32000, 'received', 'normal', ['voice']],
  ['2046', 'book', 'clientE', 'ownerD', '2026-12-16', 168000, 'review', 'medium', ['studio', 'voice']],
  ['2045', 'commercial', 'clientB', 'ownerC', '2026-12-15', 18000, 'received', 'normal', []],
  ['2044', 'concert', 'clientA', 'ownerB', '2026-12-18', 89000, 'active', 'high', ['music', 'live']],
  ['2043', 'film', 'clientD', 'ownerA', '2026-12-26', 124000, 'received', 'normal', ['cinema', 'music']],
  ['2042', 'vocals', 'clientA', 'ownerC', '2026-12-12', 46000, 'done', 'normal', ['voice', 'music']],
  ['2041', 'trailer', 'clientD', 'ownerD', '2026-12-15', 54000, 'review', 'medium', ['cinema', 'voice']],
  ['2040', 'sample', 'clientF', 'ownerC', '2026-12-21', 97000, 'active', 'normal', []],
  ['2039', 'interview', 'clientB', 'ownerB', '2026-12-10', 16000, 'done', 'normal', ['voice']],
  ['2038', 'master', 'clientC', 'ownerD', '2026-12-14', 63000, 'review', 'high', ['studio']],
  ['2037', 'series', 'clientF', 'ownerA', '2026-12-09', 81000, 'done', 'normal', ['cinema']],
] as const

const orderParents: Record<string, string | undefined> = {
  '2044': '2048', '2042': '2048', '2038': '2044', '2039': '2047', '2041': '2043',
}

type Assignment = { clientKey: typeof orders[number][2]; ownerKey: keyof typeof owners }
type Order = Assignment & {
  id: string
  title: string
  client: string
  owner: string
  avatarColor: string
  deadline: string
  budget: number
  stage: Stage
  priority: Priority
  tags: readonly (keyof typeof tags)[]
}

function person(row: Order) {
  const initials = row.owner.split(' ').map(word => word[0]).join('')
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <ControlAvatar avatar={{ initials }} className={`size-control-xs ${row.avatarColor}`} />
      <span className="truncate">{row.owner}</span>
    </span>
  )
}

function OrderDialog({ order, t, dark, onClose, apply, amount, date }: {
  order: Order
  t: Translate
  dark: boolean
  onClose: () => void
  apply: (stage: Stage) => void
  amount: string
  date: string
}) {
  const [stage, setStage] = useState(order.stage)
  const { border, radius } = defaultAppearance
  return (
    <Modal open onClose={onClose} title={order.title}>
      <div className="flex w-lg max-w-full flex-col gap-5 p-3">
        <header className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className={`text-muted ${textClasses('small')}`}>№ {order.id}</div>
            <h2 className={textClasses('h4')}>{order.title}</h2>
          </div>
          <ButtonControl label={t('close')} iconOnly leading={<IconX />} onClick={onClose}
            appearance={{ dark, border, radius, variant: 'ghost', tone: 'content' }} />
        </header>
        <RecordDetails fields={[
          { key: 'client', label: t('client'), value: order.client },
          { key: 'owner', label: t('owner'), value: person(order) },
          { key: 'budget', label: t('budget'), value: amount },
          { key: 'deadline', label: t('deadline'), value: date },
          { key: 'stage', label: t('stage'), value: (
            <SelectControl label={t('stage')} emptyLabel={t('empty')} items={stageKeys}
              itemLabels={Object.fromEntries(stageKeys.map(key => [key, t(key)]))} value={stage} width="full"
              appearance={{ ...defaultAppearance, dark }}
              onValueChange={value => {
                const next = stageKeys.find(key => key === value)
                if (next) setStage(next)
              }} />
          ) },
        ]} />
        <ButtonControl className="self-end" label={t('apply')} appearance={{ dark, border, radius, variant: 'solid' }}
          onClick={() => apply(stage)} />
      </div>
    </Modal>
  )
}

function Orders({ locale, dark, view, virtual, completion }: Props & { locale: keyof typeof messages; dark: boolean }) {
  const [groupBy, group] = useState<GroupOption>('ungrouped')
  const [hierarchical, setHierarchical] = useState(false)
  const [lineLayout, setLineLayout] = useState<LineLayout>(completion ? 'twoLines' : 'singleLine')
  const [parents, setParents] = useState(orderParents)
  const [showDone, setShowDone] = useState(true)
  const [checked, setChecked] = useState<Set<string>>(new Set())
  const [coverFormat, setCoverFormat] = useState<CoverFormat>('portrait')
  const [imageMode, setImageMode] = useState<typeof imageModes[number]>('cover')
  const [changes, change] = useState<Record<string, Partial<Assignment>>>({})
  const [ordered, reorder] = useState<readonly (typeof orders)[number][]>(orders)
  const [assignments, assign] = useState<Record<string, Stage>>({})
  const [extraTags, addTags] = useState<CardTag[]>([])
  const [rowTags, setRowTags] = useState<Record<string, string[]>>({})
  const [query, search] = useState('')
  const [pageSize, setPageSize] = useState(view === 'table' ? tablePageSize : 10)
  const [selected, select] = useState<string>()
  const [current, setView] = useState<View>(view ?? 'table')
  const t = useMemo<Translate>(() => {
    const i18n = setupI18n({ locale, messages })
    return key => i18n._(key)
  }, [locale])
  const tagOptions = [
    ...(Object.keys(tags) as (keyof typeof tags)[]).map(id => ({ id, name: t(id), color: tags[id] })),
    ...extraTags,
  ]
  function createTag(name: string) {
    const tag = { id: crypto.randomUUID(), name }
    addTags(previous => [...previous, tag])
    return tag
  }
  const amount = useMemo(() => new Intl.NumberFormat(locale, {
    style: 'currency', currency: 'RUB', maximumFractionDigits: 0,
  }).format, [locale])
  const format = useMemo(() => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }), [locale])
  const date = (row: Order) => <time dateTime={row.deadline}>{format.format(new Date(row.deadline))}</time>
  const count = view === 'table' ? (virtual ? 25000 : 2071) : ordered.length
  const allRecords = useMemo<Order[]>(() => Array.from({ length: count }, (_, index) => {
    const [reference, title, client, owner, deadline, budget, stage, priority, tags] = ordered[index % ordered.length]
    const id = count > ordered.length ? String(10000 + index) : reference
    const clientKey = changes[id]?.clientKey ?? client
    const ownerKey = changes[id]?.ownerKey ?? owner
    return {
      id, title: t(title), clientKey, client: t(clientKey), ownerKey, owner: t(ownerKey),
      avatarColor: owners[ownerKey], deadline, budget, stage: assignments[id] ?? stage, priority, tags,
    }
  }), [t, ordered, assignments, changes, count])
  const data = useMemo(() => {
    const term = query.trim().toLocaleLowerCase(locale)
    return allRecords.filter(row => [row.id, row.title, row.client, row.owner].some(text => text.toLocaleLowerCase(locale).includes(term)))
  }, [locale, allRecords, query])
  const { border, radius } = defaultAppearance
  const badge = (stage: Stage) => (
    <Tag label={t(stage)} shape="badge" appearance={{ dark, border, variant: 'soft', tone: buttonTone(dark, stages[stage]) }} />
  )
  const priority = (row: Order) => <PriorityTag value={row.priority} dark={dark} locale={locale} />
  const columns = useMemo<RecordColumns<Order>>(() => [
    { accessorKey: 'title', header: t('name'), cell: ({ row }) => (
      <RecordTitleLink href={'#order-' + row.original.id} onOpen={() => select(row.original.id)}>
        {row.original.title}
      </RecordTitleLink>
    ) },
    { accessorKey: 'id', header: t('number'), cell: ({ row }) => <span className="text-muted">№ {row.original.id}</span> },
    { accessorKey: 'client', header: t('client') },
    { id: 'stage', header: t('stage'), accessorFn: order => stageKeys.indexOf(order.stage), cell: ({ row }) => badge(row.original.stage) },
    { accessorKey: 'owner', header: t('owner'), cell: ({ row }) => person(row.original) },
    { accessorKey: 'deadline', header: t('deadline'), cell: ({ row }) => date(row.original) },
    { accessorKey: 'budget', header: t('budget'), cell: ({ row }) => amount(row.original.budget) },
  ], [dark, t, amount, format])

  const subtotal = (rows: readonly Order[]) => amount(rows.reduce((sum, row) => sum + row.budget, 0))
  const selectedOrder = allRecords.find(row => row.id === selected)
  function move(order: Order, stage: Stage) {
    assign(previous => ({ ...previous, [order.id]: stage }))
  }
  function card(row: Order) {
    return (
      <RecordCard key={row.id} reference={<>№ {row.id}</>}
        title={row.title} subtitle={row.client} onOpen={() => select(row.id)}
        summary={<>
          <span className={`tabular-nums ${textClasses('h6')}`}>{amount(row.budget)}</span>
          <span className="inline-flex items-center gap-1 text-sm text-muted">
            <IconCalendar aria-hidden className="size-icon-sm" />{date(row)}
          </span>
        </>}
        footer={person(row)} />
    )
  }
  function moveToGroup(row: Order, destination: Order) {
    if (groupBy === 'stage') return move(row, destination.stage)
    if (groupBy === 'ungrouped') return
    const key = groupBy === 'client' ? 'clientKey' : 'ownerKey'
    change(previous => ({ ...previous, [row.id]: { ...previous[row.id], [key]: destination[key] } }))
  }
  function reorderVisible(row: Order, items: readonly Order[], index: number) {
    reorder(previous => moveVisibleRecord(previous, row.id, items.map(item => item.id), index, item => item[0]))
  }
  function check(rows: Order[], enabled: boolean) {
    setChecked(previous => {
      const next = new Set(previous)
      for (const row of rows) {
        if (enabled) next.add(row.id)
        else next.delete(row.id)
      }
      return next
    })
  }
  const choice = { ...defaultAppearance, variant: 'none', dark } as const
  function pageControls(offset: number, go: (offset: number) => void) {
    const current = offset / pageSize + 1
    const pages = pageNumbers(current, Math.ceil(data.length / pageSize))
    const appearance = { ...defaultAppearance, dark, size: 'sm', fontSize: 'sm' } as const
    return {
      afterTotal: <span className="flex items-center gap-2 sm:ms-3">
        <span className="text-muted">{t('perPage')}</span>
        <SelectControl width="auto" label={t('recordsPerPage')} items={view === 'table' ? pageSizes : compactPageSizes} value={String(pageSize)}
          emptyLabel={t('empty')} appearance={{ ...appearance, variant: 'subtle' }}
          onValueChange={value => {
            if (!value) return
            setPageSize(Number(value))
            go(0)
          }} />
      </span>,
      range: <span className="flex items-center sm:gap-1">
        {pages.map((page, index) => page === null
          ? <span key={'gap-' + index} aria-hidden className="text-muted sm:px-1">…</span>
          : <ButtonControl key={page} className="min-w-control-sm max-sm:px-0.5" label={String(page)}
              aria-label={t('page') + ' ' + page} aria-current={page === current ? 'page' : undefined}
              appearance={{ ...appearance, tone: 'content', variant: page === current ? 'solid' : 'ghost' }}
              onClick={() => go((page - 1) * pageSize)} />)}
      </span>,
    }
  }
  function content(mode: View) {
    if (mode === 'table') return (
      <RecordTable label={t('table')} columns={columns} data={data} rowId={row => row.id} alignEnd={['budget']} emptyLabel={t('empty')}
        pagination={{ dark, locale, local: { size: pageSize, criteria: query, render: pageControls } }}
        onRowOpen={row => select(row.id)}
        selectAll={rows => {
          const all = !!rows.length && rows.every(item => checked.has(item.id))
          return <CheckboxControl appearance={choice} checked={all} disabled={!rows.length} label={t('selectAll')}
            indeterminate={!all && rows.some(item => checked.has(item.id))} onCheckedChange={enabled => check(rows, enabled)}>{false}</CheckboxControl>
        }}
        selectRow={row => <CheckboxControl appearance={choice} label={t('select') + ' ' + row.title} checked={checked.has(row.id)}
          onCheckedChange={enabled => check([row], enabled)}>{false}</CheckboxControl>}
        rowActions={{ label: t('actions'), render: row => <ActionMenu label={t('actions') + ' · ' + row.title}
          placement={{ side: 'right', align: 'start' }}
          appearance={{ ...defaultAppearance, dark, variant: 'ghost' }}
          trigger={<MoreButton aria-label={t('actions') + ' · ' + row.title} />}
          items={[{ id: 'open', label: t('open'), onClick: () => select(row.id) }]} /> }}
        virtual={virtual ? { height: 560, criteria: query } : undefined} />
    )
    if (mode === 'list') return (
      <RecordList<Order> label={t('list')} data={data} rowId={row => row.id} emptyLabel={t('empty')}
        moveLabel={row => t('move') + ' ' + row.title} onReorder={reorderVisible}
        hierarchy={hierarchical ? {
          parentId: row => parents[row.id], allRecords, maxDepth: 4,
          canAccept: row => row.stage !== 'done',
          completed: showDone ? row => row.stage === 'done' : undefined,
          countLabel: t(showDone ? 'doneCount' : 'childCount'),
          toggleLabel: (row, expanded) => t(expanded ? 'collapseBranch' : 'expandBranch') + ' ' + row.title,
          collapseAllLabel: t('collapseBranches'), expandAllLabel: t('expandBranches'), rootLabel: t('moveToRoot'),
          onParentChange: (row, parent) => setParents(previous => ({ ...previous, [row.id]: parent?.id })),
        } : undefined}
        grouping={groupBy === 'ungrouped' ? undefined : {
          key: row => groupBy + ':' + (groupBy === 'stage' ? row.stage : groupBy === 'client' ? row.clientKey : row.ownerKey),
          compare: (a, b) => groupBy === 'stage'
            ? stageKeys.indexOf(a.stage) - stageKeys.indexOf(b.stage)
            : a[groupBy].localeCompare(b[groupBy], locale),
          heading: row => groupBy === 'stage' ? badge(row.stage) : groupBy === 'owner' ? person(row) : row.client,
          summary: subtotal, onMove: moveToGroup, collapseAllLabel: t('collapseAll'), expandAllLabel: t('expandAll'),
        }}>
        {(row, branch) => (
          <RecordLine layout={lineLayout} branch={branch} title={row.title} status={badge(row.stage)} onOpen={() => select(row.id)}
            tags={<CardTags compact dark={dark} locale={locale} options={tagOptions}
              value={rowTags[row.id] ?? [...row.tags]} onCreate={createTag}
              onChange={value => setRowTags(previous => ({ ...previous, [row.id]: value }))} />}
            topRight={lineLayout === 'twoLines' ? [priority(row), person(row)] :
              [completion ? priority(row) : <>№ {row.id}</>, date(row)]}
            bottomRight={[date(row), row.client]}
            completion={completion ? {
              dark, label: frameLabels[locale]('completeRecord') + ' ' + row.title, checked: row.stage === 'done',
              onChange: checked => move(row, checked ? 'done' : 'active'),
            } : undefined}
            selection={completion ? undefined : {
              dark, label: t('select') + ' ' + row.title, checked: checked.has(row.id),
              onChange: value => check([row], value),
            }} />
        )}
      </RecordList>
    )
    if (!data.length) return <p role="status" className="py-6 text-center text-muted">{t('empty')}</p>
    if (mode === 'gallery') return (
      <RecordGrid label={t('gallery')}>
        {data.map(row => (
          <GalleryCard key={row.id} reference={<>№ {row.id}</>} title={row.title} onOpen={() => select(row.id)}
            mode={imageMode} coverFormat={coverFormat} image={<OrderArtwork id={row.id} />} action={badge(row.stage)}
            fields={[
              { key: 'client', label: t('client'), value: row.client },
              { key: 'owner', label: t('owner'), value: row.owner },
              { key: 'deadline', label: t('deadline'), value: date(row) },
              { key: 'budget', label: t('budget'), value: amount(row.budget) },
            ]} />
        ))}
      </RecordGrid>
    )
    return (
      <RecordBoard label={t('kanban')} emptyLabel={t('drop')} rowId={row => row.id}
        moveLabel={row => t('move') + ' ' + row.title}
        columns={stageKeys.map(id => {
          const records = data.filter(row => row.stage === id)
          return { id, label: t(id), heading: badge(id), summary: subtotal(records), records }
        })}
        onMove={(row, column, index) => {
          const stage = stageKeys.find(key => key === column.id)
          if (!stage) return
          if (stage !== row.stage) move(row, stage)
          reorderVisible(row, column.records, index)
        }}>
        {card}
      </RecordBoard>
    )
  }
  return (
    <Tabs.Root value={current} onValueChange={next => {
      const mode = viewKeys.find(key => key === next)
      if (mode) setView(mode)
    }} className="flex min-h-0 min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        {!view && (
          <Tabs.List aria-label={t('views')} className="flex max-w-full gap-1 overflow-x-auto rounded-lg bg-surface p-1">
            {viewKeys.map(key => {
              const Icon = views[key]
              return (
                <Tabs.Tab key={key} value={key} render={<ButtonControl label={t(key)} leading={<Icon />}
                  appearance={{ dark, border, radius, tone: key === current ? 'accent' : 'content', variant: key === current ? 'soft' : 'ghost' }} />} />
              )
            })}
          </Tabs.List>
        )}
        {current === 'list' && (
          <div className="flex flex-wrap items-center gap-2">
            <SelectControl width="auto" label={t('layout')} items={lineLayouts} value={lineLayout}
              itemLabels={{ singleLine: t('singleLine'), twoLines: t('twoLines') }} emptyLabel={t('singleLine')}
              appearance={{ ...defaultAppearance, variant: 'subtle', size: 'sm', fontSize: 'sm', dark }}
              onValueChange={value => setLineLayout(value === 'twoLines' ? value : 'singleLine')} />
            <SelectControl width="auto" label={t('groupBy')} items={groupOptions} value={groupBy}
              itemLabels={Object.fromEntries(groupOptions.map(key => [key, t(key)]))} emptyLabel={t('ungrouped')}
              appearance={{ ...defaultAppearance, variant: 'subtle', size: 'sm', fontSize: 'sm', dark }}
              onValueChange={value => group(groupOptions.find(key => key === value) ?? 'ungrouped')} />
            <div>
              <SwitchControl label={t('hierarchy')} checked={hierarchical} onCheckedChange={setHierarchical}
                appearance={{ ...defaultAppearance, variant: 'none', size: 'sm', fontSize: 'sm', dark }} />
            </div>
            {hierarchical && (
              <div>
                <SwitchControl label={t('showDone')} checked={showDone} onCheckedChange={setShowDone}
                  appearance={{ ...defaultAppearance, variant: 'none', size: 'sm', fontSize: 'sm', dark }} />
              </div>
            )}
          </div>
        )}
        {current === 'gallery' && (
          <div className="flex flex-wrap gap-2">
            <SelectControl width="auto" label={t('image')} items={imageModes} value={imageMode}
              itemLabels={{ cover: t('cover'), avatar: t('avatar') }} emptyLabel={t('cover')}
              appearance={{ ...defaultAppearance, variant: 'subtle', size: 'sm', fontSize: 'sm', dark }}
              onValueChange={value => setImageMode(value === 'avatar' ? value : 'cover')} />
            {imageMode === 'cover' && <CoverFormatControl value={coverFormat} onChange={setCoverFormat} dark={dark} t={t} />}
          </div>
        )}
        <div className="flex min-w-0 grow basis-80 flex-wrap items-center justify-between gap-x-3 gap-y-2 sm:justify-end">
          <span className="text-sm text-muted">{t('total')} · {data.length} · <strong className="font-semibold tabular-nums">{subtotal(data)}</strong></span>
          <div className="min-w-28 max-w-56 flex-1">
            <InputControl label={t('search')} leading={<IconSearch />} value={query} onValueChange={search}
              trailingAction={query ? { label: t('clear'), icon: <IconX />, onClick: () => search('') } : undefined}
              appearance={{ ...defaultAppearance, dark }} />
          </div>
        </div>
      </div>
      {view ? content(view) : viewKeys.map(key => (
        <Tabs.Panel key={key} value={key} className="min-w-0 outline-none">{key === current && content(key)}</Tabs.Panel>
      ))}
      {selectedOrder && <OrderDialog order={selectedOrder} t={t} dark={dark}
        amount={amount(selectedOrder.budget)} date={new Date(selectedOrder.deadline).toLocaleDateString(locale, { dateStyle: 'long', timeZone: 'UTC' })}
        onClose={() => select(undefined)} apply={stage => { move(selectedOrder, stage); select(undefined) }} />}
    </Tabs.Root>
  )
}

function Records(props: Props) {
  return (
    <Showcase title={locale => messages[locale].title} fitViewport={props.view === 'table'}>
      {options => <Orders {...options} {...props} />}
    </Showcase>
  )
}

const meta = { title: 'Components/Records', component: Records } satisfies Meta<typeof Records>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Table: Story = { args: { view: 'table' } }
export const VirtualTable: Story = { args: { view: 'table', virtual: true } }
export const List: Story = { args: { view: 'list' } }
export const ListWithCompletion: Story = { args: { view: 'list', completion: true } }
export const Kanban: Story = { args: { view: 'kanban' } }
export const Gallery: Story = { args: { view: 'gallery' } }
