import { Button } from '@base-ui/react/button'
import { Tabs } from '@base-ui/react/tabs'
import { setupI18n } from '@lingui/core'
import type { Meta, StoryObj } from '@storybook/react-vite'
import { IconCalendar, IconLayoutGrid, IconLayoutKanban, IconSearch, IconTable, IconX } from '@tabler/icons-react'
import { useMemo, useState } from 'react'
import en from '../../../resources/i18n/en/record-views.json'
import ru from '../../../resources/i18n/ru/record-views.json'
import { ButtonControl, InputControl } from '../ActionControls'
import { SelectControl } from '../ChoiceControls'
import { ControlAvatar } from '../ControlAvatar'
import { Modal } from '../Modal'
import { Showcase } from '../Showcase'
import { Tag } from '../Tag'
import { buttonTone } from '../button-preview'
import { defaultAppearance } from '../control-appearance'
import { textClasses } from '../typography'
import { RecordBoard } from './RecordBoard'
import { OrderArtwork } from './OrderArtwork'
import { GalleryCard, RecordCard, RecordDetails, RecordGrid } from './RecordCard'
import { RecordTable, type RecordColumns } from './RecordTable'

const messages = { en, ru: ru satisfies typeof en }
const stages = { received: 'blue', active: 'violet', review: 'amber', done: 'emerald' } as const
const owners = { ownerA: 'text-blue-500', ownerB: 'text-violet-500', ownerC: 'text-rose-500', ownerD: 'text-teal-500' }
const views = { table: IconTable, kanban: IconLayoutKanban, gallery: IconLayoutGrid }
type View = keyof typeof views
const groupOptions = ['ungrouped', 'stage', 'client', 'owner'] as const
const imageModes = ['cover', 'avatar'] as const
type GroupOption = typeof groupOptions[number]
type Props = { view?: View; grouping?: GroupOption }
type Stage = keyof typeof stages
type Message = keyof typeof en
type Translate = (key: Message) => string
const stageKeys = Object.keys(stages) as Stage[]
const viewKeys = Object.keys(views) as View[]

// Stable keys keep local edits independent of the language and active view.
const orders = [
  ['2048', 'album', 'clientA', 'ownerA', '2026-12-22', 245000, 'active'],
  ['2047', 'podcast', 'clientC', 'ownerB', '2026-12-19', 32000, 'received'],
  ['2046', 'book', 'clientE', 'ownerD', '2026-12-16', 168000, 'review'],
  ['2045', 'commercial', 'clientB', 'ownerC', '2026-12-15', 18000, 'received'],
  ['2044', 'concert', 'clientA', 'ownerB', '2026-12-18', 89000, 'active'],
  ['2043', 'film', 'clientD', 'ownerA', '2026-12-26', 124000, 'received'],
  ['2042', 'vocals', 'clientA', 'ownerC', '2026-12-12', 46000, 'done'],
  ['2041', 'trailer', 'clientD', 'ownerD', '2026-12-15', 54000, 'review'],
  ['2040', 'sample', 'clientF', 'ownerC', '2026-12-21', 97000, 'active'],
  ['2039', 'interview', 'clientB', 'ownerB', '2026-12-10', 16000, 'done'],
  ['2038', 'master', 'clientC', 'ownerD', '2026-12-14', 63000, 'review'],
  ['2037', 'series', 'clientF', 'ownerA', '2026-12-09', 81000, 'done'],
] as const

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

function Orders({ locale, dark, view, grouping }: Props & { locale: keyof typeof messages; dark: boolean }) {
  const [groupBy, group] = useState<GroupOption>(grouping ?? 'ungrouped')
  const [imageMode, setImageMode] = useState<typeof imageModes[number]>('cover')
  const [changes, change] = useState<Record<string, Partial<Assignment>>>({})
  const [ordered, reorder] = useState<readonly (typeof orders)[number][]>(orders)
  const [assignments, assign] = useState<Record<string, Stage>>({})
  const [query, search] = useState('')
  const [selected, select] = useState<string>()
  const [current, setView] = useState<View>(view ?? 'table')
  const t = useMemo<Translate>(() => {
    const i18n = setupI18n({ locale, messages })
    return key => i18n._(key)
  }, [locale])
  const amount = useMemo(() => new Intl.NumberFormat(locale, {
    style: 'currency', currency: 'RUB', maximumFractionDigits: 0,
  }).format, [locale])
  const format = useMemo(() => new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }), [locale])
  const date = (row: Order) => <time dateTime={row.deadline}>{format.format(new Date(row.deadline))}</time>
  const data = useMemo<Order[]>(() => {
    const term = query.trim().toLocaleLowerCase(locale)
    return ordered.map(([id, title, client, owner, deadline, budget, stage]) => {
      const clientKey = changes[id]?.clientKey ?? client
      const ownerKey = changes[id]?.ownerKey ?? owner
      return {
        id, title: t(title), clientKey, client: t(clientKey), ownerKey, owner: t(ownerKey),
        avatarColor: owners[ownerKey], deadline, budget, stage: assignments[id] ?? stage,
      }
    }).filter(row => [row.id, row.title, row.client, row.owner].some(text => text.toLocaleLowerCase(locale).includes(term)))
  }, [locale, t, ordered, assignments, changes, query])
  const { border, radius } = defaultAppearance
  const badge = (stage: Stage) => (
    <Tag label={t(stage)} shape="badge" appearance={{ dark, border, variant: 'soft', tone: buttonTone(dark, stages[stage]) }} />
  )
  const columns = useMemo<RecordColumns<Order>>(() => [
    { accessorKey: 'id', header: t('number'), cell: ({ row }) => <span className="text-muted">№ {row.original.id}</span> },
    { accessorKey: 'title', header: t('name'), cell: ({ row }) => (
      <Button type="button" className="cursor-pointer font-semibold hover:text-accent hover:underline" onClick={() => select(row.original.id)}>
        {row.original.title}
      </Button>
    ) },
    { accessorKey: 'client', header: t('client'), getGroupingValue: row => row.clientKey },
    { id: 'stage', header: t('stage'), accessorFn: order => stageKeys.indexOf(order.stage), cell: ({ row }) => badge(row.original.stage) },
    { accessorKey: 'owner', header: t('owner'), getGroupingValue: row => row.ownerKey, cell: ({ row }) => person(row.original) },
    { accessorKey: 'deadline', header: t('deadline'), cell: ({ row }) => date(row.original) },
    { accessorKey: 'budget', header: t('budget'), cell: ({ row }) => amount(row.original.budget) },
  ], [dark, t, amount, format])

  const subtotal = (rows: Order[]) => amount(rows.reduce((sum, row) => sum + row.budget, 0))
  const selectedOrder = data.find(row => row.id === selected)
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
  function content(mode: View) {
    if (mode === 'table') return (
      <RecordTable label={t('table')} columns={columns} data={data} rowId={row => row.id} alignEnd={['budget']} emptyLabel={t('empty')}
        grouping={groupBy === 'ungrouped' ? undefined : {
          column: groupBy, heading: row => groupBy === 'stage' ? badge(row.stage) : groupBy === 'owner' ? person(row) : row.client,
          summary: subtotal, onMove: moveToGroup, moveLabel: row => t('move') + ' ' + row.title,
          collapseAllLabel: t('collapseAll'), expandAllLabel: t('expandAll'),
        }} />
    )
    if (!data.length) return <p role="status" className="py-6 text-center text-muted">{t('empty')}</p>
    if (mode === 'gallery') return (
      <RecordGrid label={t('gallery')}>
        {data.map(row => (
          <GalleryCard key={row.id} reference={<>№ {row.id}</>} title={row.title} onOpen={() => select(row.id)}
            mode={imageMode} image={<OrderArtwork id={row.id} />} action={badge(row.stage)}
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
          // Anchor the move to visible neighbours so filtering never removes
          // hidden orders or changes the relative order of untouched records.
          const peers = column.records.filter(peer => peer.id !== row.id)
          const anchor = peers[index] ?? peers.at(-1)
          if (!anchor) return
          reorder(previous => {
            const item = previous.find(([id]) => id === row.id)
            if (!item) return previous
            const next = previous.filter(order => order !== item)
            const position = next.findIndex(([id]) => id === anchor.id)
            next.splice(position + (peers[index] ? 0 : 1), 0, item)
            return next
          })
        }}>
        {card}
      </RecordBoard>
    )
  }
  return (
    <Tabs.Root value={current} onValueChange={next => {
      const mode = viewKeys.find(key => key === next)
      if (mode) setView(mode)
    }} className="flex min-w-0 flex-col gap-3">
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
        {current === 'table' && (
          <SelectControl width="auto" label={t('groupBy')} items={groupOptions} value={groupBy}
            itemLabels={Object.fromEntries(groupOptions.map(key => [key, t(key)]))} emptyLabel={t('ungrouped')}
            appearance={{ ...defaultAppearance, variant: 'subtle', size: 'sm', fontSize: 'sm', dark }}
            onValueChange={value => group(groupOptions.find(key => key === value) ?? 'ungrouped')} />
        )}
        {current === 'gallery' && (
          <SelectControl width="auto" label={t('image')} items={imageModes} value={imageMode}
            itemLabels={{ cover: t('cover'), avatar: t('avatar') }} emptyLabel={t('cover')}
            appearance={{ ...defaultAppearance, variant: 'subtle', size: 'sm', fontSize: 'sm', dark }}
            onValueChange={value => setImageMode(value === 'avatar' ? value : 'cover')} />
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
    <Showcase title={locale => messages[locale].title}>
      {options => <Orders {...options} {...props} />}
    </Showcase>
  )
}

const meta = { title: 'Components/Records', component: Records } satisfies Meta<typeof Records>
export default meta
type Story = StoryObj<typeof meta>
export const Default: Story = {}
export const Table: Story = { args: { view: 'table' } }
export const Kanban: Story = { args: { view: 'kanban' } }
export const Gallery: Story = { args: { view: 'gallery' } }
export const GroupedTable: Story = { args: { view: 'table', grouping: 'stage' } }
