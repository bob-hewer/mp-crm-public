import './board.css'
import { IconChevronLeft, IconChevronRight, IconPlus } from '@tabler/icons-react'
import { useContext, useState, type ComponentProps } from 'react'
import { ButtonControl } from '../../ui/ActionControls'
import { colorAccent } from '../../ui/catalog-colors'
import { TaskEntry } from './TaskEntry'
import { Tag } from '../../ui/Tag'
import { defaultAppearance } from '../../ui/control-appearance'
import { RecordBoard, type BoardColumn } from '../../ui/records/RecordBoard'
import { PreferencesContext } from '../preferences'
import { Card, defaultFields, type Row } from './Cards'
import { ColumnActions, type LaneAction } from './Columns'
import { dark, allowed, isStart, move, t, type Board, type Edit, type Kind, type Lane, type Variant } from './model'

export function initialBoard(kind: Kind): Board {
  const tasks = kind === 'tasks'
  const pipeline = kind === 'pipeline'
  const lanes: Lane[] = [
    { id: 'new', name: tasks ? t('Новая') : t('Новый'), color: '#3783ef', outcome: 'open' },
    { id: 'work', name: t('В работе'), color: '#e89e23', outcome: 'open' },
    { id: 'done', name: tasks ? t('Завершена') : t('Завершён'), color: '#16a477', outcome: 'completed' },
    { id: 'cancel', name: tasks ? t('Отменена') : t('Отменён'), color: '#d36a77', outcome: 'cancelled' },
  ]
  if (tasks) lanes.unshift({ id: 'backlog', name: t('Без доски'), color: '#9399a3', fixed: true })
  return {
    kind, group: 'status', alternate: kind === 'board' ? [
      { id: 'new', name: t('Нет оплаты'), color: '#93a4b5' },
      { id: 'work', name: t('Аванс'), color: '#8b5cf6' },
      { id: 'done', name: t('Оплачен'), color: '#16a477' },
      { id: 'cancel', name: t('Возврат'), color: '#d36a77' },
    ] : [],
    name: tasks ? t('Доска задач') : pipeline ? t('Основной пайплайн') : t('Канбан'),
    lanes, fields: defaultFields(kind), order: 'manual', creation: [], total: tasks ? 'none' : 'duration',
    metric: 'sum', coloring: 'none', colorField: 'stage', limit: '', personal: '', shared: pipeline,
    transitions: pipeline ? [
      { from: 'new', to: 'work', hooks: ['notify'] }, { from: 'new', to: 'cancel' },
      { from: 'work', to: 'done' }, { from: 'work', to: 'cancel' }, { from: 'work', to: 'new' },
      { from: 'done', to: 'work' }, { from: 'cancel', to: 'new' },
    ] : [],
  }
}

function total(board: Board, rows: Row[]) {
  const field = board.total
  if (field === 'none') return
  const values = rows.map(row => row[field])
  const sum = values.reduce((a, b) => a + b, 0)
  const count = values.length
  const result = !count ? 0 : ({
    sum, count, average: sum / count, min: Math.min(...values), max: Math.max(...values),
  })[board.metric]
  const unit = board.metric === 'count' ? '' : field === 'duration' ? t(' ч') : ' ₽'
  const label = { sum: t('Сумма'), average: t('Среднее'), min: t('Минимум'), max: t('Максимум'), count: t('Заполнено') }
  const caption = field === 'duration' ? t('Длительность') : t('Сумма')
  return <span data-aggregate="" className="pointer-events-none relative flex items-center justify-between gap-2 bg-surface px-3">
    <span className="truncate">{caption === label[board.metric] ? caption : caption + ' · ' + label[board.metric]}</span>
    <span className="shrink-0 font-medium text-content tabular-nums">
      {result.toLocaleString('ru-RU', { maximumFractionDigits: 1 })}{unit}
    </span>
  </span>
}

const action = { ...defaultAppearance, dark, size: 'xs', variant: 'ghost', tone: 'content' } as const
const compare = (a: Row, b: Row) => a.title.localeCompare(b.title, 'ru')
function Dot({ lane }: { lane: Lane }) {
  return <span aria-hidden data-lane-color="" className="block size-2.5 shrink-0 rounded-full ring ring-outline"
    style={{ backgroundColor: colorAccent(lane.color) }} />
}

function Heading({ lane, variant }: { lane: Lane; variant: Variant }) {
  if (variant === 'B') return <span className="pointer-events-none min-w-0">
    <Tag label={lane.name} labelControl={<span className="truncate font-semibold text-content">{lane.name}</span>}
      shape="pill" accent={colorAccent(lane.color)} leading={<span className="grid size-full place-items-center"><Dot lane={lane} /></span>}
      appearance={{ dark, border: defaultAppearance.border, size: 'sm', variant: 'soft', tone: 'accent' }} />
  </span>
  return <>
    {variant === 'C' && <span aria-hidden data-heading-fill="" className="pointer-events-none absolute inset-0"
      style={{ backgroundColor: colorAccent(lane.color), opacity: 0.13 }} />}
    <span className="pointer-events-none relative flex min-w-0 items-center gap-2">
      <Dot lane={lane} />{lane.name}
    </span>
  </>
}

export function Kanban({ board, variant, tags, addTag, rows, filtered, change, replace, open, create, select, notify }: Pick<ComponentProps<typeof Card>, 'tags' | 'addTag'> & {
  board: Board; variant: Variant; rows: Row[]; filtered: Row[]; change: Edit; replace: (next: Row[]) => void
  open: (row: Row) => void; create: (lane: string) => void; select: (action: LaneAction) => void; notify: (msg: string) => void
}) {
  const { kanbanColumnWidth } = useContext(PreferencesContext)
  const [folded, fold] = useState(true)
  const lanes = board.lanes.filter(lane => !lane.hidden)
  const automatic = board.order === 'automatic'
  const columns = lanes.map((lane): BoardColumn<Row> => {
    const records = filtered.filter(row => row.lane === lane.id)
    const canCreate = board.kind === 'pipeline' ? isStart(lane) : !board.creation.length || board.creation.includes(lane.id)
    return {
      id: lane.id, label: lane.name,
      fixed: lane.fixed, heading: <Heading lane={lane} variant={variant} />, records: automatic ? records.sort(compare) : records,
      collapsed: lane.fixed && folded && <button className="flex w-full cursor-pointer flex-col items-center gap-2 py-3"
        onClick={() => fold(false)}><IconChevronRight size={16} /><Dot lane={lane} />
        <span className="font-semibold [writing-mode:vertical-rl]">{lane.name}</span>{records.length}</button>,
      quickEntry: canCreate && board.kind === 'tasks' && <TaskEntry lane={lane} create={row => replace([row, ...rows])} />,
      summary: <>
        <span className="relative ms-auto flex min-h-6 items-center gap-1">
          {canCreate && board.kind !== 'tasks' && <ButtonControl iconOnly label={t('Создать') + ' · ' + lane.name} leading={<IconPlus />}
            appearance={action} onClick={() => create(lane.id)} />}
          {lane.fixed ? <ButtonControl iconOnly appearance={action} label={t('Свернуть')} leading={<IconChevronLeft />}
            onClick={() => fold(true)} /> : <ColumnActions board={board} change={change} lane={lane} show={select} />}
        </span>
        {total(board, records)}
      </>,
    }
  })
  function relocate(row: Row, column: BoardColumn<Row>, index: number) {
    const source = board.lanes.find(item => item.id === row.lane)!
    const target = board.lanes.find(item => item.id === column.id)!
    if (source !== target && !allowed(board, source, target))
      return notify(t('Переход запрещён') + ' · ' + source.name + ' → ' + target.name)
    if (board.kind === 'pipeline' && source !== target) {
      const active = (id: string) => board.lanes.find(item => item.id === id)?.outcome === 'open'
      const rest = rows.filter(item => item !== row)
      const full = (items: Row[], config: Pick<Lane, 'limit' | 'personal'>) =>
        (!!config.limit && items.length >= Number(config.limit)) ||
        (!!config.personal && !!row.owner && items.filter(item => item.owner === row.owner).length >= Number(config.personal))
      if (full(rest.filter(item => item.lane === target.id), target)) return notify(t('Достигнут лимит колонки') + ' · ' + target.name)
      if (!active(source.id) && active(target.id) && full(rest.filter(item => active(item.lane)), board))
        return notify(t('Достигнут лимит доски'))
    }
    const next = rows.filter(item => item !== row)
    const peers = column.records.filter(item => item !== row)
    const before = peers[index]
    const slot = before ? next.indexOf(before) : peers.length ? next.indexOf(peers.at(-1)!) + 1 : next.length
    next.splice(slot, 0, { ...row, lane: column.id })
    replace(next)
  }
  return <RecordBoard columnWidth={kanbanColumnWidth} label={board.name} columns={columns} emptyLabel={t('Нет записей')} rowId={row => row.id}
    moveLabel={row => row.title} onMove={relocate}
    automaticIndex={automatic ? (row, column) => column.records.filter(item => compare(item, row) < 0).length : undefined}
    onMoveColumn={(from, to) => {
      const visible = move(lanes, from, to)
      let i = 0
      change({ lanes: board.lanes.map(lane => lane.hidden ? lane : visible[i++]) })
    }}>
    {row => <Card row={row} board={board} open={() => open(row)} tags={tags} addTag={addTag}
      update={patch => replace(rows.map(item => item.id === row.id ? { ...item, ...patch } : item))} />}
  </RecordBoard>
}
