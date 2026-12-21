import { DragDropProvider } from '@dnd-kit/react'
import { isSortable, useSortable } from '@dnd-kit/react/sortable'
import { IconGripVertical } from '@tabler/icons-react'
import { InputControl } from '../../ui/ActionControls'
import { SelectControl } from '../../ui/ChoiceControls'
import { CrmField } from '../../ui/CrmField'
import { MultiChoiceControl } from '../../ui/MultiChoiceControl'
import { SettingsDialog } from '../../ui/SettingsDialog'
import { CheckboxControl } from '../../ui/ValueControls'
import { PipelineRules } from './Pipeline'
import { defaultAppearance } from '../../ui/control-appearance'
import { ViewFilter } from './Filters'
import { FieldPicker } from './Cards'
import { isStart, move, t, type Board, type Edit, type Lane } from './model'

function Choice<T extends string>({ label, value, labels, change, disabled }: {
  label: string; value: T; labels: Record<T, string>; change: (next: T) => void; disabled?: boolean
}) {
  const items = Object.keys(labels) as T[]
  return <CrmField dark={false} standalone widthUnits="full" label={label} fieldType="enum" disabled={disabled}>
    {control => <SelectControl {...control} width="full" items={items} itemLabels={labels} value={value}
      emptyLabel={t('Нет вариантов')} onValueChange={next => {
        const selected = items.find(item => item === next)
        if (selected) change(selected)
      }} />}
  </CrmField>
}

function MainSettings({ board, edit }: { board: Board; edit: Edit }) {
  const creation = board.lanes.filter(lane => board.kind !== 'pipeline' || isStart(lane))
  const names = Object.fromEntries(creation.map(lane => [lane.id, lane.name]))
  const fields = <div className="min-w-0 self-end">
    <FieldPicker fields={board.fields} change={fields => edit({ fields })} inMenu={false} kind={board.kind} />
  </div>
  return <div className="grid min-w-0 grid-cols-1 items-start gap-2.5 @lg:grid-cols-2">
    {board.kind === 'board' && <Choice label={t('Группировать по')} value={board.group}
      labels={{ status: t('Статус'), payment: t('Оплата') }}
      change={group => { if (group !== board.group) edit({ group, lanes: board.alternate, alternate: board.lanes, creation: [] }) }} />}
    <Choice label={t('Порядок карточек')} value={board.order} change={order => edit({ order })}
      labels={{ automatic: t('По сортировке'), manual: t('Ручной (общий для доски)') }} />
    <CrmField dark={false} standalone widthUnits="full" fieldType="multi_enum" label={t('Создание в колонках')}>
      {control => <MultiChoiceControl {...control} width="full" items={creation.map(lane => lane.id)} itemLabels={names}
        value={board.creation} placeholder={board.creation.length ? undefined : board.kind === 'pipeline' ? creation[0]?.name : t('Все колонки')}
        emptyLabel={t('Нет вариантов')} removeLabel={t('Убрать')} onValueChange={creation => edit({ creation })} />}
    </CrmField>
    {board.kind === 'board' && fields}
    <Choice label={t('Итог по столбцу')} value={board.total} change={total => edit({ total })}
      labels={{ none: t('Без итога'), duration: t('Длительность'), amount: t('Сумма') }} />
    <Choice label={t('Показатель')} value={board.metric} change={metric => edit({ metric })} disabled={board.total === 'none'}
      labels={{ sum: t('Сумма'), average: t('Среднее'), max: t('Максимум'), min: t('Минимум'), count: t('Заполнено') }} />
    <Choice label={t('Цвет карточек')} value={board.coloring} change={coloring => edit({ coloring })}
      labels={{ none: t('Без цвета'), option: t('По цвету варианта') }} />
    <Choice label={t('Поле')} value={board.colorField} change={colorField => edit({ colorField })} disabled={board.coloring === 'none'}
      labels={{ stage: board.kind === 'tasks' ? t('Колонка') : board.kind === 'pipeline' ? t('Этап') : board.group === 'payment' ? t('Оплата') : t('Статус'), priority: t('Приоритет') }} />
    {board.kind !== 'board' && (['limit', 'personal'] as const).map(key =>
      <CrmField key={key} dark={false} standalone widthUnits="full" fieldType="integer"
        label={key === 'limit' ? t('Общий лимит на доску') : t('Лимит на исполнителя')}>
        {control => <InputControl {...control} inputMode="numeric" value={board[key]} placeholder={t('Без лимита')}
          onValueChange={value => {
            if (!value || /^[1-9]\d*$/.test(value) && Number(value) <= 1_000_000_000) edit({ [key]: value })
          }} />}
      </CrmField>)}
    <div className={board.kind === 'board' ? '@lg:col-span-2' : ''}>
      <ViewFilter base={board.base} save={base => edit({ base })} />
    </div>
    {board.kind !== 'board' && fields}
  </div>
}

function Column({ lane, index, lastVisible, toggle, reorder }: {
  lane: Lane; index: number; lastVisible: boolean; toggle: (checked: boolean) => void; reorder: (from: number, to: number) => void
}) {
  const drag = useSortable({ id: lane.id, index, disabled: !!lane.fixed, transition: { duration: 150 } })
  return <li ref={drag.ref} className="flex min-w-0 items-center justify-between gap-2 bg-surface px-2 data-dnd-dragging:shadow-lg">
    <CheckboxControl appearance={defaultAppearance} label={lane.name} checked={!lane.hidden} disabled={lastVisible}
      onCheckedChange={toggle}>
      <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: lane.color }} />{lane.name}
    </CheckboxControl>
    {!lane.fixed && <button type="button" ref={drag.handleRef} aria-label={t('Переместить') + ' · ' + lane.name}
      className="grid size-8 shrink-0 touch-none cursor-grab place-items-center rounded-md text-muted hover:bg-elevated hover:text-content active:cursor-grabbing"
      aria-keyshortcuts="Shift+ArrowUp Shift+ArrowDown" onKeyDown={event => {
        if (!event.shiftKey || !['ArrowUp', 'ArrowDown'].includes(event.key)) return
        event.preventDefault()
        reorder(index, index + (event.key === 'ArrowUp' ? -1 : 1))
      }}>
      <IconGripVertical aria-hidden size={14} />
    </button>}
  </li>
}

function Columns({ lanes, change }: { lanes: Lane[]; change: (lanes: Lane[]) => void }) {
  const visible = lanes.filter(lane => !lane.hidden)
  function reorder(from: number, to: number) {
    if (from !== to && lanes[from] && lanes[to] && !lanes[from].fixed && !lanes[to].fixed) change(move(lanes, from, to))
  }
  return <DragDropProvider onDragEnd={({ canceled, operation: { source } }) => {
    if (!canceled && isSortable(source)) reorder(lanes.findIndex(lane => lane.id === source.id), source.index)
  }}>
    <ul aria-label={t('Видимые колонки')} className="divide-y divide-divider overflow-clip rounded-lg border border-divider">
      {lanes.map((lane, index) => <Column key={lane.id} lane={lane} index={index} reorder={reorder}
        lastVisible={!lane.hidden && visible.length === 1}
        toggle={checked => change(lanes.map(item => item === lane ? { ...item, hidden: !checked } : item))} />)}
    </ul>
  </DragDropProvider>
}

export function BoardSettings({ board, change, close }: { board: Board; change: Edit; close: () => void }) {
  return <SettingsDialog title={t('Настроить') + ' · ' + board.name} dark={false} onClose={close}>
    <MainSettings board={board} edit={change} />
    <section className="grid min-w-0 grid-cols-1 gap-1.5">
      <h3 className="px-1 font-medium">{t('Видимые колонки')}</h3>
      <Columns lanes={board.lanes} change={lanes => change({ lanes })} />
    </section>
    {board.kind === 'pipeline' && <PipelineRules board={board} change={change} />}
  </SettingsDialog>
}
