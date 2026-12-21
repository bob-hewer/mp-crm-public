import { useState, type ReactNode } from 'react'
import studio from '../../../resources/i18n/ru/record-views.json'
import { colorAccent } from '../../ui/catalog-colors'
import { calendarFormats, rangeSeparator } from '../../ui/calendar-values'
import { PriorityTag } from '../../ui/card/CardPriority'
import { coverAspect, type CoverFormat } from '../../ui/CoverFormat'
import { ControlAvatar } from '../../ui/ControlAvatar'
import { CardTags, type CardTag } from '../../ui/card/CardTags'
import { CardSchedule, emptySchedule, scheduleSummary, type ScheduleValue } from '../../ui/card/CardSchedule'
import { OrderArtwork } from '../../ui/records/OrderArtwork'
import { RecordCard } from '../../ui/records/RecordCard'
import { textClasses } from '../../ui/typography'
import { VisibleFields } from '../../ui/VisibleFields'
import { dark, t, type Board, type Kind, type PickerProps } from './model'

export type Row = {
  id: string
  title: string
  lane: string
  owner: string
  priority: 'high' | 'normal' | 'low'
  duration: number
  amount: number
  date: string
  tags: string[]
  cover?: CoverFormat
  avatar?: string
  taskSchedule?: ScheduleValue
  start?: string
  client?: string
  reason?: string
  project?: string
  contact?: string
  email?: string
  positions?: string
  createdAt?: string
  updatedAt?: string
}

export function sampleRows(kind: Kind): Row[] {
  const anna = t('Анна Орлова')
  const rows: (Row & { task: string })[] = [
    { id: '2047', title: studio.podcast, task: t('Согласовать план выпуска'), lane: 'new',
      owner: anna, priority: 'high', duration: 4, amount: 32000, date: '2026-12-23', tags: [studio.voice],
      client: studio.clientC, project: t('По пути'), contact: t('Лиза Белова'), email: 'liza@example.org',
      positions: t('Монтаж, чистка речи'), createdAt: '2026-12-20', updatedAt: '2026-12-21' },
    { id: '2045', title: studio.commercial, task: t('Подобрать голос для джингла'), lane: 'new',
      owner: '', priority: 'normal', duration: 2, amount: 18000, date: '', tags: [],
      client: studio.clientB, positions: t('Запись диктора'), createdAt: '2026-12-20' },
    { id: '2043', title: studio.film, task: t('Подготовить музыкальные эскизы'), lane: 'new',
      owner: studio.ownerD, priority: 'low', duration: 12, amount: 124000, date: '2026-12-29', tags: [studio.cinema, studio.music],
      client: studio.clientD, project: t('Фестиваль короткого метра'), createdAt: '2026-12-19', cover: 'portrait' },
    { id: '2048', title: studio.album, task: t('Записать вокал для альбома'), lane: 'work',
      owner: anna, priority: 'high', duration: 24, amount: 245000, date: '2026-12-22', start: '2026-12-20', tags: [studio.music, studio.studio],
      client: studio.clientA, project: t('Девять песен'), contact: t('Павел Зимин'), email: 'pavel@example.org',
      positions: t('Аренда студии, сведение'), createdAt: '2026-12-10', updatedAt: '2026-12-21', cover: 'square' },
    { id: '2046', avatar: 'ИЛ', title: studio.book, task: t('Проверить главы аудиокниги'), lane: 'work',
      owner: studio.ownerC, priority: 'high', duration: 16, amount: 168000, date: '2026-12-24', start: '2026-12-21', tags: [studio.voice],
      client: studio.clientE, project: t('Ветер с моря'), positions: t('Озвучка, монтаж'), createdAt: '2026-12-16' },
    { id: '2044', title: studio.concert, task: t('Свести запись концерта'), lane: 'work',
      owner: studio.ownerB, priority: 'normal', duration: 8, amount: 89000, date: '2026-12-25', tags: [studio.live],
      client: studio.clientA, contact: t('Павел Зимин'), email: 'pavel@example.org', createdAt: '2026-12-16' },
    { id: '2042', title: studio.vocals, task: t('Отправить финальный микс'), lane: 'done',
      owner: studio.ownerC, priority: 'normal', duration: 5, amount: 46000, date: '2026-12-19', tags: [studio.studio, studio.voice],
      client: studio.clientA, project: t('Окна'), createdAt: '2026-12-12', updatedAt: '2026-12-19' },
    { id: '2041', title: studio.trailer, task: t('Утвердить озвучку трейлера'), lane: 'done',
      owner: anna, priority: 'normal', duration: 3, amount: 54000, date: '2026-12-17', tags: [],
      client: studio.clientD, positions: t('Запись диктора'), createdAt: '2026-12-12', updatedAt: '2026-12-17' },
    { id: '2039', title: studio.interview, task: t('Убрать шумы в интервью'), lane: 'cancel',
      owner: studio.ownerB, priority: 'low', duration: 2, amount: 16000, date: '', tags: [studio.voice],
      client: studio.clientB, createdAt: '2026-12-10' },
    { id: '2040', title: studio.sample, task: t('Собрать звуки для выставки'), lane: 'backlog',
      owner: '', priority: 'normal', duration: 10, amount: 97000, date: '', tags: [studio.music],
      client: studio.clientF, createdAt: '2026-12-21' },
  ]
  return rows.filter(row => kind === 'tasks' || row.lane !== 'backlog')
    .map(({ task, ...row }) => kind === 'tasks' ? { ...row, title: task, project: row.title } : row)
}

export function defaultFields(kind: Kind): string[] {
  return kind === 'tasks' ? ['owner', 'priority', 'schedule'] :
    ['client', 'owner', 'amount', 'schedule']
}

const relations = ['client', 'contact', 'project']

function captions(kind: Kind): Record<string, string> {
  return {
    schedule: t('Сроки'), owner: kind === 'tasks' ? t('Исполнитель') : t('Ответственный'),
    client: t('Клиент'), contact: t('Контакт'), project: t('Проект'), positions: t('Позиции заказа'),
    amount: t('Сумма'), duration: t('Длительность'), priority: t('Приоритет'),
    number: t('Номер'), createdAt: t('Дата создания'), createdBy: t('Кто создал'),
    updatedAt: t('Дата изменения'), updatedBy: t('Кто изменил'),
    'client.name': t('Название'), 'client.contact': t('Контакт'), 'contact.name': t('Имя'),
    'contact.email': t('Электронная почта'), 'project.name': t('Название'), 'project.owner': t('Ответственный'),
  }
}

function label(key: string, names: Record<string, string>) {
  return key.includes('.') ? names[key.split('.')[0]] + '.' + names[key] : names[key]
}

export function FieldPicker({ kind, fields, change, inMenu }: PickerProps) {
  const [active, expand] = useState<string>()
  const names = captions(kind)
  const local = Object.keys(names).filter(key => !key.includes('.'))
  const order = new Set([...fields, ...local])
  return <VisibleFields dark={dark} inMenu={inMenu} label={t('Отображаемые поля')}
    searchLabel={t('Поиск поля')} emptyLabel={t('Нет доступных полей')}
    items={[...order].map(key => ({ key, label: label(key, names), visible: fields.includes(key) }))}
    relations={{ active, expand, groups: relations.map(key => ({ key, label: names[key] })),
      children: Object.keys(names).filter(key => key.startsWith(active + '.'))
        .map(key => ({ key, label: names[key], visible: fields.includes(key) })) }}
    change={(key, show) => change(show ? [...fields, key] : fields.filter(field => field !== key))} />
}

const priorities = {
  high: { color: '#dc2626', label: t('Высокий') },
  normal: { color: '#64748b', label: t('Обычный') },
  low: { color: '#0284c7', label: t('Низкий') },
}
const tagColors: Record<string, string> = {
  [studio.music]: 'violet', [studio.studio]: 'blue', [studio.voice]: 'teal', [studio.live]: 'rose', [studio.cinema]: 'amber',
}
const currency = new Intl.NumberFormat('ru-RU', { style: 'currency', currency: 'RUB', maximumFractionDigits: 0 })
const hours = new Intl.NumberFormat('ru-RU', { style: 'unit', unit: 'hour' })
const date = calendarFormats.ru.display

function value(row: Row, key: string): ReactNode {
  switch (key) {
    case 'number': return '№ ' + row.id
    case 'owner': return row.owner
    case 'client': case 'client.name': return row.client
    case 'contact': case 'contact.name': case 'client.contact': return row.contact
    case 'contact.email': return row.email
    case 'project': case 'project.name': return row.project
    case 'project.owner': return row.project && row.owner
    case 'positions': return row.positions
    case 'createdAt': return row.createdAt && date(row.createdAt)
    case 'updatedAt': return row.updatedAt && date(row.updatedAt)
    case 'createdBy': return row.createdAt && studio.ownerA
    case 'updatedBy': return row.updatedAt && row.owner
    case 'duration': return hours.format(row.duration)
    case 'amount': return currency.format(row.amount)
    case 'priority': return <PriorityTag dark={dark} locale="ru" value={row.priority} {...priorities[row.priority]} />
  }
}

export const initialTags: CardTag[] = Object.entries(tagColors).map(([name, color]) => ({ id: name, name, color }))

function dates(row: Row): ScheduleValue {
  if (row.taskSchedule) return row.taskSchedule
  return { ...emptySchedule, allDay: true, endpoints: { start: row.start ?? '', end: row.date } }
}

export function schedule(row: Row) {
  return scheduleSummary(dates(row), 'ru') ?? ''
}

export function Card({ row, board, open, update, tags, addTag }: {
  row: Row; board: Board; open: () => void; update: (changes: Partial<Row>) => void
  tags: CardTag[]; addTag: (name: string) => CardTag
}) {
  const names = captions(board.kind)
  const details = board.fields.filter(key => key !== 'schedule' && names[key])
  const cover = row.cover
  const color = board.coloring === 'none' ? undefined : board.colorField === 'priority'
    ? priorities[row.priority].color : colorAccent(board.lanes.find(lane => lane.id === row.lane)?.color)
  return <div className={cover || row.avatar ? '[&>article>header]:-mx-3 [&>article>header]:-mt-3 [&>article>header>span]:w-full' : ''}>
    <RecordCard title={row.title} color={color} onOpen={open}
      reference={cover ? <span data-cover={cover} className={'block overflow-hidden rounded-t-lg ' + coverAspect(cover)}><OrderArtwork id={row.id} /></span>
        : row.avatar && <span data-avatar="" className="flex justify-center pt-3">
          <ControlAvatar className="w-1/2 text-blue-500" avatar={{ initials: row.avatar }} />
        </span>}
      summary={<>
        {details.length > 0 && <dl className="grid w-full min-w-0 grid-cols-[fit-content(42%)_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5">
          {details.map(key => <div className="contents" key={key}>
            <dt className={'min-w-0 wrap-anywhere text-muted ' + textClasses('small')}>{label(key, names)}</dt>
            <dd className={'min-w-0 wrap-anywhere tabular-nums ' + textClasses('body', 'sm')}>{value(row, key)}</dd>
          </div>)}
        </dl>}
        <div className="w-full min-w-0">
          <CardTags dark={dark} locale="ru" compact options={tags} value={row.tags} onCreate={addTag}
            onChange={next => update({ tags: next })} />
        </div>
      </>}
      footer={board.fields.includes('schedule') && <CardSchedule dark={dark} locale="ru" compact value={dates(row)}
        available={{ interval: true, start: true, end: true, deadline: !!row.taskSchedule, allDay: !!row.taskSchedule }}
        onChange={next => {
          if (!row.taskSchedule) return update({ start: next.endpoints?.start || undefined, date: next.endpoints?.end ?? '' })
          const [start, end] = next.range.split(rangeSeparator)
          update({ taskSchedule: next, start: start || undefined, date: end || next.deadline.slice(0, 10),
            duration: (next.duration ?? 0) / 3600 })
        }} />} />
  </div>
}
