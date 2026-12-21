import { IconGripVertical } from '@tabler/icons-react'
import { InputControl } from '../../ui/ActionControls'
import { SelectControl } from '../../ui/ChoiceControls'
import { colorAccent } from '../../ui/catalog-colors'
import { CrmField } from '../../ui/CrmField'
import { MultiChoiceControl } from '../../ui/MultiChoiceControl'
import { RecordList } from '../../ui/records/RecordList'
import { SettingsDialog } from '../../ui/SettingsDialog'
import { CheckboxControl } from '../../ui/ValueControls'
import { PipelineRules } from './Pipeline'
import { defaultAppearance } from '../../ui/control-appearance'
import { ViewFilter } from './ViewFilter'
import { FieldPicker } from './Cards'
import { dark, isStart, move, t, type Board, type Edit, type Lane } from './model'

function Choice<T extends string>({ label, value, labels, change, disabled }: {
  label: string; value: T; labels: Record<T, string>; change: (next: T) => void; disabled?: boolean
}) {
  const items = Object.keys(labels) as T[]
  return <CrmField dark={dark} standalone widthUnits="full" label={label} fieldType="enum" disabled={disabled}>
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
    <CrmField dark={dark} standalone widthUnits="full" fieldType="multi_enum" label={t('Создание в колонках')}>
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
      <CrmField key={key} dark={dark} standalone widthUnits="full" fieldType="integer"
        label={key === 'limit' ? t('Общий лимит на доску') : t('Лимит на исполнителя')}>
        {control => <InputControl {...control} inputMode="numeric" value={board[key]} placeholder={t('Без лимита')}
          onValueChange={value => {
            if (!value || /^[1-9]\d*$/.test(value) && Number(value) <= 1_000_000_000) edit({ [key]: value })
          }} />}
      </CrmField>)}
    <div className={board.kind === 'board' ? '@lg:col-span-2' : ''}>
      <ViewFilter board={board} change={edit} />
    </div>
    {board.kind !== 'board' && fields}
  </div>
}

function Columns({ lanes, change }: { lanes: Lane[]; change: (lanes: Lane[]) => void }) {
  const visible = lanes.filter(lane => !lane.hidden)
  return <RecordList data={lanes} rowId={lane => lane.id} dragSurface canMove={lane => !lane.fixed}
    label={t('Видимые колонки')} emptyLabel={t('Нет колонок')} moveLabel={lane => t('Переместить') + ' · ' + lane.name}
    onReorder={(lane, _, to) => {
      if (!lanes[to]?.fixed) change(move(lanes, lanes.indexOf(lane), to))
    }}>
    {lane => <div className="flex min-w-0 flex-1 items-center gap-2 pe-2">
      <CheckboxControl appearance={{ ...defaultAppearance, dark, variant: 'none', size: 'sm' }} label={lane.name}
        checked={!lane.hidden} disabled={!lane.hidden && visible.length === 1}
        onCheckedChange={checked => change(lanes.map(item => item === lane ? { ...item, hidden: !checked } : item))}>
        {false}
      </CheckboxControl>
      <span className="size-2.5 shrink-0 rounded-full" style={{ backgroundColor: colorAccent(lane.color) }} />
      <span className="truncate select-none">{lane.name}</span>
      {!lane.fixed && <IconGripVertical aria-hidden size={11} className="pointer-events-none ms-auto shrink-0 text-muted" />}
    </div>}
  </RecordList>
}

export function BoardSettings({ board, change, close }: { board: Board; change: Edit; close: () => void }) {
  return <SettingsDialog title={t('Настроить') + ' · ' + board.name} dark={dark} onClose={close}>
    <MainSettings board={board} edit={change} />
    <section className="grid min-w-0 grid-cols-1 gap-1.5">
      <h3 className="px-1 font-medium">{t('Видимые колонки')}</h3>
      <Columns lanes={board.lanes} change={lanes => change({ lanes })} />
    </section>
    {board.kind === 'pipeline' && <PipelineRules board={board} change={change} />}
  </SettingsDialog>
}
