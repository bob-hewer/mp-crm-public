import { IconFilter } from '@tabler/icons-react'
import { useState } from 'react'
import { ButtonControl, dialogSecondary } from '../../ui/ActionControls'
import { Alert } from '../../ui/feedback/Feedback'
import { SettingsDialog } from '../../ui/SettingsDialog'
import { FilterPanel } from '../Filter'
import { attributes, hasFormula, hasOpaque, operand, restore, type Draft } from '../filter-model'
import type { FieldInfo, Schema } from '../schema'
import type { Row } from './Cards'
import { dark, t, type Board, type Edit } from './model'

const choices = ['eq', 'ne', 'oneOf', 'notOneOf', 'isNull']
const text = ['contains', 'startsWith', 'endsWith', ...choices]
const ordered = [...choices, 'gt', 'gte', 'lt', 'lte']

export function recordSchema(board: Board): Schema {
  const fields: Schema['fields'] = {}
  function add(key: keyof Row, label: string, kind = 'text', options?: { key: string; label: string }[]) {
    const multiple = kind === 'text[]'
    const operators = multiple ? ['contains', 'notContains', 'isNull'] : options ? choices : kind === 'text' ? text : ordered
    const field: FieldInfo = {
      type: multiple ? 'multi_enum' : options ? 'enum' : kind === 'text' ? 'short_text' : kind,
      settings: { label, ...options && { options } }, create: false, update: false, multiple,
      attributes: [{ key, kind, role: 'value', sortable: !multiple, operators }],
    }
    fields[key] = field
  }
  const tasks = board.kind === 'tasks'
  add('title', t('Название'))
  add('owner', tasks ? t('Исполнитель') : t('Ответственный'))
  add('priority', t('Приоритет'), 'text', [
    { key: 'high', label: t('Высокий') }, { key: 'normal', label: t('Обычный') }, { key: 'low', label: t('Низкий') },
  ])
  add('lane', tasks ? t('Колонка') : board.group === 'payment' ? t('Оплата') : board.kind === 'pipeline' ? t('Этап') : t('Статус'),
    'text', board.lanes.map(lane => ({ key: lane.id, label: lane.name })))
  add('amount', t('Сумма'), 'integer')
  add('duration', t('Длительность, ч'), 'integer')
  add('start', t('Начало'), 'date')
  add('date', t('Срок'), 'date')
  add('tags', t('Теги'), 'text[]')
  add('client', t('Клиент'))
  add('project', t('Проект'))
  add('contact', t('Контакт'))
  add('email', t('Электронная почта'))
  add('positions', t('Позиции заказа'))
  add('id', t('Номер'))
  add('createdAt', t('Дата создания'), 'date')
  add('updatedAt', t('Дата изменения'), 'date')
  return { object: tasks ? 'Task' : 'Order', revision: 'demo', maxHops: 0, titleField: 'title', fields }
}

// Only local fields are exposed to the editor. Its decoded operators include
// negations, so a negative comparison also works inside a nested group.
function predicate(draft: Draft): (row: Row) => boolean {
  if (draft.kind === 'saved') return () => false
  if (draft.kind === 'group') {
    const tests = draft.args.map(predicate)
    return row => draft.op === 'and' ? tests.every(test => test(row)) : tests.some(test => test(row))
  }
  const { attr, op, rightField } = draft
  const values = draft.values.map(value => operand(attr, value))
  return row => {
    const fields: Record<string, Row[keyof Row]> = row
    const left = fields[attr.key]
    const right = rightField ? fields[rightField.key] : values[0]
    const empty = left == null || left === '' || Array.isArray(left) && !left.length
    const a = String(left ?? '').toLowerCase()
    const b = String(right ?? '').toLowerCase()
    switch (op) {
      case 'isNull': return empty
      case 'isNotNull': return !empty
      case 'eq': return left === right
      case 'ne': return left !== right
      case 'oneOf': case 'notOneOf': {
        const list = Array.isArray(right) ? right : values
        return list.some(item => item === left) === (op === 'oneOf')
      }
      case 'contains': case 'notContains':
        return (Array.isArray(left) ? left.some(tag => tag.toLowerCase() === b) : a.includes(b)) === (op === 'contains')
      case 'startsWith': case 'notStartsWith': return a.startsWith(b) === (op === 'startsWith')
      case 'endsWith': case 'notEndsWith': return a.endsWith(b) === (op === 'endsWith')
      case 'gt': case 'gte': case 'lt': case 'lte': {
        if (empty || right == null || right === '') return false
        const order = typeof left === 'number' ? left - Number(right) : a.localeCompare(b)
        return op === 'gt' ? order > 0 : op === 'gte' ? order >= 0 : op === 'lt' ? order < 0 : order <= 0
      }
      default: return false
    }
  }
}

export function recordPredicate(board: Board): (row: Row) => boolean {
  if (!board.base) return () => true
  return predicate(restore(board.base, attributes(recordSchema(board))))
}

export function ViewFilter({ board, change }: { board: Board; change: Edit }) {
  const [open, show] = useState(false)
  const [invalid, warn] = useState(false)
  const title = t('Фильтр записей')
  const schema = recordSchema(board)
  const close = () => show(false)
  function apply(base?: object) {
    const draft = base && restore(base, attributes(schema))
    if (draft && (hasOpaque(draft) || hasFormula(draft))) return warn(true)
    change({ base })
    close()
  }
  return <>
    <ButtonControl leading={<IconFilter />} label={title} aria-pressed={!!board.base}
      appearance={{ ...dialogSecondary(dark), tone: board.base ? 'accent' : 'content' }}
      onClick={() => { warn(false); show(true) }} />
    {open && <SettingsDialog wide dark={dark} title={title} onClose={close}>
      {invalid && <Alert dark={dark} tone="warning" title={t('Для этой доски выберите условие по полю без формулы.')} />}
      <FilterPanel dark={dark} deterministic schema={schema} csrfToken="" value={board.base}
        onApply={apply} onClose={close} onEdit={() => warn(false)} />
    </SettingsDialog>}
  </>
}
