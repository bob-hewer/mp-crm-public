import { applyTranslations, createI18n } from '../i18n'
import { expect, it } from 'vitest'
import { attributes } from './filter-model'
import { displayProjection, displayValues } from './display-path'
import { scheduleText } from './schedule'
import { arrows, elapsed, stageWindow } from '../ui/card/card-stages'
import {
  localizedFieldCaption, catalog, describeLayout, display, options, personalRelationTable, parseLayout, recordSchema, relationColumns, relationModes,
  displayKeys, layoutFields, listFields, scheduleKey, translateCatalog, translateSchema, valueFields,
} from './schema'

it('keeps object palette colors and explicit RGB colors in the same readable catalog', () => {
  const items = ['primary', 'rose', '#AbCdEf'].map((color, index) => ({
    object: 'Order' + index, color, icon: '3d-cube-sphere', navigation: true, actions: ['read'],
  }))
  expect(catalog.parse({ revision: 'r', items }).items).toEqual(items)
  expect(catalog.safeParse({ revision: 'r', items: [{ ...items[0], color: 'other' }] }).success).toBe(false)
})

it('keeps the configured order of available expanded views, even without a table', () => {
  expect(relationModes({ views: ['calendar', 'kanban'], calendarFields: [], boardFields: [] })).toEqual(['calendar', 'kanban'])
  expect(relationModes({ views: ['calendar'], calendarFields: [] })).toEqual(['calendar'])
  expect(relationModes({ views: ['kanban'] })).toEqual(['table'])
  expect(relationModes()).toEqual(['table'])
})

it('merges personal expanded columns and widths without altering shared criteria or inline settings', () => {
  const shared = { columns: ['name'], expandedColumns: ['name', 'day'], expandedWidths: { day: 150 }, filter: { op: 'eq' } }
  const resized = personalRelationTable(shared, { widths: { name: 368 } }, true)
  expect(resized).toEqual({ ...shared, expandedWidths: { day: 150, name: 368 } })
  expect(personalRelationTable(shared, { columns: [] }, true)).toEqual({ ...shared, expandedColumns: [] })
  expect(personalRelationTable(shared, { columns: ['day'], widths: { day: 156 } }, false)).toEqual({
    ...shared, columns: ['day'], widths: { day: 156 },
  })
  expect(personalRelationTable(shared, { columns: ['day'], filter: {} }, false)).toBe(shared)
  expect(personalRelationTable(shared, { widths: { day: 0 } }, true)).toBe(shared)
  expect(shared.expandedWidths).toEqual({ day: 150 })
})

const field = { type: 'short_text', create: true, update: true, multiple: false }
it('preserves the resolved result type of calculated fields', () => {
  const result = recordSchema.parse({ revision: 'r', maxHops: 2, object: 'Artist',
    fields: {
      earliest: { ...field, type: 'expression', calculated: true,
        attributes: [{ key: 'earliest', role: 'value', kind: 'datetime', sortable: true }],
        program: { result: 'datetime' } },
    },
  })
  expect(result.fields.earliest.program?.result).toBe('datetime')
  expect(result.fields.earliest.attributes[0].kind).toBe('datetime')
})
it('derives missing English option names from the key and keeps explicit translations', () => {
  const keys = ['inProgress', 'InProgress', 'IN_PROGRESS', 'in-progress', 'in_progress']
  const options = [
    ...keys.map(key => ({ key, label: 'В работе', labels: { ru: 'В работе' } })),
    { key: 'httpAPIError', label: 'Ошибка', labels: { ru: 'Ошибка' } },
    { key: 'sentOut', label: 'Отправлено', labels: { ru: 'Отправлено', en: 'Delivered' } },
  ]
  const data = { revision: 'r', maxHops: 2, object: 'Order', fields: {
    stage: { ...field, type: 'enum', attributes: [{ key: 'stage', role: 'value', kind: 'text', sortable: true }], settings: { options } },
  } }
  const en = translateSchema(data, 'en').fields.stage
  for (const key of keys) expect(display(en, { stage: key })).toBe('In progress')
  expect(display(en, { stage: 'httpAPIError' })).toBe('Http api error')
  expect(display(en, { stage: 'sentOut' })).toBe('Delivered')
  expect(display(translateSchema(data, 'ru').fields.stage, { stage: 'inProgress' })).toBe('В работе')
})

it('projects translated selector captions onto all pipeline descriptions without mutating the response', () => {
  const graph = { selector: 'route', field: 'stage', start: 'new', stages: ['new', 'done'] }
  const data = recordSchema.parse({ revision: 'r', maxHops: 2, object: 'Order', fields: {
    route: { ...field, attributes: [], type: 'enum', settings: { options: [
      { key: 'main', label: 'Main pipeline', labels: { ru: 'Продажи', en: 'Sales' } },
      { key: 'afterSales', label: 'Сопровождение', labels: { ru: 'Сопровождение' } },
      'direct',
    ] } },
  }, pipelines: [
    { ...graph, key: 'main', label: 'Main pipeline' },
    { ...graph, key: 'afterSales', label: 'Сопровождение' },
    { ...graph, key: 'direct', label: 'Direct orders' },
  ] })
  expect(translateSchema(data, 'ru').pipelines?.map(p => p.label)).toEqual(['Продажи', 'Сопровождение', 'Direct orders'])
  expect(translateSchema(data, 'en').pipelines?.map(p => p.label)).toEqual(['Sales', 'After sales', 'Direct orders'])
  expect(data.pipelines?.[0].label).toBe('Main pipeline')
})

it('localizes a single unnamed pipeline and leaves a custom pipeline name alone', () => {
  const data = { revision: 'r', maxHops: 2, object: 'Order', fields: {}, pipelines: [
    { field: 'stage', start: 'new', stages: ['new'], key: 'main', label: '' },
  ] }
  expect(translateSchema(data, 'ru').pipelines?.[0].label).toBe('Основной пайплайн')
  expect(translateSchema(data, 'en').pipelines?.[0].label).toBe('Main pipeline')
  data.pipelines[0].label = 'B2B'
  expect(translateSchema(data, 'ru').pipelines?.[0].label).toBe('B2B')
})

it('localizes a resource category, its resources and work mode independently of user fields', () => {
  const items = [{ object: 'ResourceSection', actions: ['read'], navigation: true }]
  const catalog = translateCatalog({ revision: 'r', items }, 'ru')
  expect(catalog.items.map(item => item.pluralLabel)).toEqual(['Категории ресурсов'])
  const column = { ...field, attributes: [] }
  const section = { revision: 'r', maxHops: 2, object: 'ResourceSection', fields: {
    name: column, resources: column, wipLimit: { ...column, type: 'integer' }, kind: { ...column, type: 'enum', settings: { options: ['person', 'place', 'equipment'] },
      attributes: [{ key: 'kind', role: 'value', kind: 'text', sortable: true }] },
    requiresPresence: { ...column, type: 'boolean', settings: { displayMode: 'select', nullable: true },
      attributes: [{ key: 'requiresPresence', role: 'value', kind: 'boolean', sortable: true }] },
  } }
  const ru = translateSchema(section, 'ru').fields
  expect(ru.resources.settings?.label).toBe('Ресурсы')
  expect(ru.wipLimit.settings?.label).toBe('Максимальный WIP категории')
  expect(display(ru.kind, { kind: 'person' })).toBe('Человек')
  expect(display(ru.requiresPresence, { requiresPresence: false })).toBe('Длительная работа без бронирования (WIP)')
  expect(display(ru.requiresPresence, { requiresPresence: null })).toBe('Оба режима')
  expect(display(ru.requiresPresence, {})).toBe('')
  const other = translateSchema({ ...section, object: 'Other' }, 'ru').fields
  expect(display(other.requiresPresence, { requiresPresence: false })).toBe('false')
})
const schema = {
  revision: 'r', object: 'Order', maxHops: 2, titleField: 'title',
  fields: {
    price: { ...field, type: 'currency', attributes: [
      { key: 'amount', role: 'value', kind: 'decimal', sortable: true },
      { key: 'unit', role: 'currency', kind: 'text', sortable: false },
    ] },
    title: { ...field, attributes: [{ key: 'title', role: 'value', kind: 'text', sortable: true }] },
  },
}

it('decodes all returned roles and keeps the original decimal precision', () => {
  const { fields } = recordSchema.parse(schema)
  expect(display(fields.price, { amount: '123456789123456789.70', unit: 'RUB' })).toBe('123456789123456789.70 RUB')
  expect(display(fields.price, {})).toBe('')
})

it('round trips a renderer document, rejecting missing, duplicate and undeclared fields', () => {
  const source = recordSchema.parse(schema)
  const layout = describeLayout(source)
  expect(layout[0].groups[0].rows).toEqual([['price']])
  expect(parseLayout(layout, ['price'], source)).toEqual(layout)
  expect(parseLayout(layout, ['title'], source)).toBeUndefined()
  layout[0].groups[0].rows = [['price'], ['price']]
  expect(parseLayout(layout, ['price'], source)).toBeUndefined()
  layout[0].groups[0].rows = [['title']]
  expect(parseLayout(layout, ['title'], source)).toBeUndefined()
  layout[0].groups[0].rows = [['lost']]
  expect(parseLayout(layout, ['lost'], source)).toBeUndefined()
})

it('validates original layout dependencies before retiring old title placements', () => {
  const source = recordSchema.parse(schema)
  const layout = describeLayout(source)
  layout[0].groups[0].rows = [['title'], ['price', 'title']]
  expect(parseLayout(layout, ['price'], source, 'read')).toBeUndefined()
  expect(parseLayout(layout, ['price', 'title'], source, 'read')).toEqual(describeLayout(source))
  expect(parseLayout(layout, ['price', 'title'], source)).toBeUndefined()
  layout[0].groups[0].rows.push(['price'])
  expect(parseLayout(layout, ['price', 'title'], source, 'read')).toBeUndefined()
})

it('defaults audit fields to record information and respects explicit placements elsewhere', () => {
  const audit = ['createdAt', 'createdBy', 'updatedAt', 'updatedBy']
  const source = recordSchema.parse({ ...schema, fields: {
    ...schema.fields, ...Object.fromEntries(audit.map(name => [name, schema.fields.title])),
  } })
  const generated = describeLayout(source)
  const first = generated[0].groups[0]
  expect(first.style).toBe('linear')
  expect(first.rows.flat()).not.toContain('createdAt')
  expect(generated[0].sections?.[1].titleKey).toBe('taskRecordInfo')
  expect(generated[0].groups.slice(1).map(group => group.rows.flat())).toEqual([audit.slice(0, 2), audit.slice(2)])
  const original = [{ title: '', titleKey: 'main', sections: [
    { title: '', columns: 1 }, { title: '', titleKey: 'taskRecordInfo', columns: 1 },
  ], groups: [
    { ...first, rows: [['price'], ['createdBy']], settings: { createdBy: { style: 'linear', title: 'Author', units: 2 } } },
    { ...first, section: 1, rows: [['createdAt'], ['price']], settings: { price: { style: 'linear', labelWidth: 96 } } },
  ] }]
  const parsed = parseLayout(original, ['price', 'createdBy', 'createdAt'], source, 'read')
  expect(parsed?.[0].groups[0]).toMatchObject({
    style: 'linear', settings: { createdBy: { style: 'linear', title: 'Author', units: 2 } },
  })
  expect(parsed?.[0].groups[1]).toMatchObject({
    style: 'tile', settings: { price: { style: 'tile', labelWidth: 96 } },
  })
  expect(original[0].groups[1].style).toBe('linear')
  expect(parseLayout(parsed, ['price', 'createdBy', 'createdAt'], source)).toEqual(parsed)
})

it('centres active arrows without losing reachable stages at the edges', () => {
  const steps = ['a', 'b', 'c', 'd', 'e']
  expect(stageWindow(steps, 'a', 500)).toEqual(['a', 'b', 'c'])
  expect(stageWindow(steps, 'd', 500)).toEqual(['c', 'd', 'e'])
  expect(stageWindow(steps, 'c', 300)).toEqual(['c', 'd'])
  expect(stageWindow(steps, 'c', 170)).toEqual(['c'])
})

it('uses authored order for earlier stages and available branches, separating terminal actions', () => {
  const graph = { stages: ['new', 'won', 'work', 'lost', 'a', 'b', 'review'], success: 'won', failure: 'lost' }
  expect(arrows('work', graph, [
    { to: 'new', kind: 'move' }, { to: 'b', kind: 'move' }, { to: 'a', kind: 'move' },
    { to: 'won', kind: 'complete' }, { to: 'lost', kind: 'cancel' },
  ])).toEqual(['new', 'work', 'a', 'b'])
  expect(arrows('work', graph, [])).toEqual(['new', 'work'])
  expect(arrows('new', graph, [{ to: 'work', kind: 'move' }])).toEqual(['new', 'work'])
  expect(elapsed(90010)).toBe('25:00:10')
})

it('displays members under the logical key when attributes have distinct names', () => {
  const members = { ...field, multiple: true, type: 'multi_contact',
    attributes: [{ key: 'contactValue', role: 'value', kind: 'text', sortable: false }] }
  expect(display(members, { contacts: [{ value: 'A' }, { value: 'B' }] }, 'contacts')).toBe('A, B')
})

it('provides local identity captions after explicit translations and labels, without changing technical keys', () => {
  const plain = schema.fields.title
  const role = { ...schema, object: 'Role', fields: {
    name: plain, key: plain, users: { ...plain, settings: { label: 'Staff' } },
    groups: { ...plain, settings: { translations: { ru: 'Подразделения' } } },
  } }
  const ru = translateSchema(role, 'ru').fields
  expect(ru.key.settings?.label).toBe('Ключ роли')
  expect(ru.users.settings?.label).toBe('Staff')
  expect(ru.groups.settings?.label).toBe('Подразделения')
  expect(translateSchema(role, 'en').fields.key.settings?.label).toBe('Role key')
  expect(translateSchema({ ...role, object: 'Order' }, 'ru').fields.key.settings).toBeUndefined()
  expect(role.fields.name).not.toHaveProperty('settings')
  expect(translateCatalog({ revision: 'r', items: [{ object: 'User', navigation: false, actions: [] }] }, 'ru').items[0])
    .toMatchObject({ object: 'User', label: 'Пользователь', pluralLabel: 'Пользователи' })
})

it('localizes factory task and audit fields even on custom objects without overwriting installation captions', () => {
  const field = schema.fields.title
  const source = { ...schema, object: 'Task', fields: { deadline: field, createdAt: field, name: { ...field, settings: { label: 'Subject' } } } }
  expect(translateSchema(source, 'ru').fields.deadline.settings?.label).toBe('Дедлайн')
  expect(translateSchema(source, 'ru').fields.name.settings?.label).toBe('Subject')
  expect(translateSchema({ ...source, object: 'Order' }, 'ru').fields.createdAt.settings?.label).toBe('Дата создания')
  expect(translateSchema({ ...source, object: 'Order' }, 'ru').fields.deadline.settings).toBeUndefined()
  expect(translateSchema(source, 'en').fields.deadline.settings?.label).toBe('Deadline')
  const tagged = { ...source, object: 'Order', fields: { tags: { ...field, type: 'multi_enum', multiple: true } } }
  expect(translateSchema({ ...tagged, tagField: 'tags' }, 'ru').fields.tags.settings?.label).toBe('Теги')
  expect(translateSchema({ ...tagged, tagField: 'tags' }, 'en').fields.tags.settings?.label).toBe('Tags')
  const tag = { key: 'b6f82ace', label: 'Priority', labels: { ru: 'Приоритет' } }
  const localized = translateSchema({ ...tagged, tagField: 'tags', fields: {
    tags: { ...tagged.fields.tags, settings: { options: [tag] } },
  } }, 'en')
  expect(localized.fields.tags.settings?.options).toEqual([tag])
  expect(translateSchema(tagged, 'ru').fields.tags.settings).toBeUndefined()
  const described = recordSchema.parse({ ...tagged, descriptionField: 'description', fields: {
    description: { ...field, type: 'rich_text', settings: { label: 'Description' } },
  } })
  expect(translateSchema(described, 'ru').fields.description.settings?.label).toBe('Описание')
  expect(translateSchema(described, 'en').fields.description.settings?.label).toBe('Description')
  expect(describeLayout(described)[0].groups[0].rows).toEqual([])
  const legacy = { ...described, fields: { description: { ...field, type: 'long_text' } } }
  expect(translateSchema(legacy, 'ru').fields.description.settings).toBeUndefined()
  expect(describeLayout(legacy)[0].groups[0].rows).toEqual([['description']])
  const generated = { ...tagged, fields: {
    name: { ...field, settings: { label: 'Name' } },
    status: { ...field, settings: { label: 'Status', translations: { ru: 'Состояние' } } },
  } }
  expect(translateSchema(generated, 'ru').fields.name.settings?.label).toBe('Название')
  expect(translateSchema(generated, 'ru').fields.status.settings?.label).toBe('Состояние')
  expect(translateSchema(generated, 'en').fields.name.settings?.label).toBe('Name')
})

it('localizes task priorities without replacing their calendar colors or custom labels', () => {
  const field = schema.fields.title
  const priorities = [
    { key: 'low', label: 'low', color: '#64748b' },
    { key: 'normal', label: 'normal', color: '#2563eb' },
    { key: 'high', label: 'Important', color: '#c2410c' },
    { key: 'urgent', label: 'urgent', color: '#dc2626' },
  ]
  const source = { ...schema, object: 'Task', fields: {
    allDay: { ...field, type: 'boolean' },
    priority: { ...field, type: 'enum', settings: { options: priorities } },
  } }
  const ru = translateSchema(source, 'ru').fields
  expect(ru.allDay.settings?.label).toBe('Весь день')
  expect(ru.priority.settings?.label).toBe('Приоритет')
  expect(ru.priority.settings?.options).toEqual(priorities.map((item, index) =>
    ({ ...item, label: ['Низкий', 'Обычный', 'Important', 'Срочный'][index] })))
  expect(translateSchema(source, 'en').fields.priority.settings?.options).toContainEqual({ ...priorities[3], label: 'Urgent' })
  expect(translateSchema({ ...source, object: 'Order' }, 'ru').fields.priority.settings?.options).toEqual(priorities)
})

it('labels imported task fields and workflow values without changing saved keys', () => {
  const field = schema.fields.title
  const source = { ...schema, object: 'Task', fields: {
    importedCompletedAt: { ...field, type: 'datetime' },
    importedCrmRoot: { ...field, type: 'boolean' },
    importedRollUpDueDate: { ...field, type: 'boolean' },
    importedLocationObject: field,
    importedWorkflowStatus: { ...field, type: 'enum', settings: { options: ['form', 'approval', 'completed', 'cancelled'] } },
    importedLocation: { ...field, type: 'enum', settings: {
      options: ['list', 'inbox', 'crm'].map(key => ({ key, label: key })),
    } },
  } }
  const ru = translateSchema(source, 'ru').fields
  const en = translateSchema(source, 'en').fields
  for (const [key, field] of Object.entries(ru)) {
    expect(field.settings?.label).toMatch(/\(импорт\)$/)
    expect(en[key].settings?.label).toMatch(/\(imported\)$/)
  }
  expect(options(ru.importedWorkflowStatus).map(item => item.label)).toEqual(['Форма', 'Согласование', 'Выполнена', 'Отменена'])
  expect(options(en.importedWorkflowStatus).map(item => item.label)).toEqual(['Form', 'Approval', 'Completed', 'Cancelled'])
  expect(options(ru.importedLocation).map(item => item.label)).toEqual(['Список', 'Входящие', 'CRM'])
  expect(options(en.importedLocation).map(item => item.label)).toEqual(['List', 'Inbox', 'CRM'])
  expect(options(ru.importedLocation).map(item => item.key)).toEqual(['list', 'inbox', 'crm'])
  expect(translateSchema({ ...source, object: 'Order' }, 'ru').fields).toEqual(source.fields)
})

it('distinguishes board column behavior from task status captions', () => {
  const values = { ...schema.fields.title, type: 'enum', settings: { options: [
    { key: 'open', label: 'open' }, 'completed', { key: 'cancelled', label: 'Rejected' },
  ] } }
  const board = translateSchema({ ...schema, object: 'TaskStage', fields: { outcome: values } }, 'ru')
  expect(board.fields.outcome.settings?.options).toEqual([
    { key: 'open', label: 'Обычная', color: 'blue' },
    { key: 'completed', label: 'Завершает задачу', color: 'emerald' },
    { key: 'cancelled', label: 'Rejected' },
  ])
  const task = translateSchema({ ...schema, object: 'Task', fields: { status: values } }, 'en')
  expect(task.fields.status.settings?.options).toContainEqual({ key: 'open', label: 'Open', color: 'blue' })
})

it('labels resource booking and management limits only on the resource card', () => {
  const field = schema.fields.title
  const source = { ...schema, object: 'PlanningResource', fields: {
    allBookingUsers: field, bookingUsers: field, allManagers: field, managers: field,
  } }
  const ru = translateSchema(source, 'ru').fields
  expect(ru.allBookingUsers.settings?.label).toBe('Бронировать могут все')
  expect(ru.bookingUsers.settings?.label).toBe('Кто может бронировать')
  expect(ru.allManagers.settings?.label).toBe('Управлять бронированиями могут все')
  expect(ru.managers.settings?.label).toBe('Кто может управлять бронированиями')
  expect(translateSchema(source, 'en').fields.managers.settings?.label).toBe('Booking managers')
  expect(translateSchema({ ...source, object: 'Booking' }, 'ru').fields.managers.settings).toBeUndefined()
})

it('keeps table settings on multiple relations and projects only readable list columns', () => {
  const source = recordSchema.parse(schema)
  source.fields.items = { ...source.fields.title }
  const layout = describeLayout(source)
  const table = { columns: ['price', 'secret'], widths: { price: 250, secret: 140 } }
  layout[0].groups[0].settings = { items: { relationView: 'table', tables: { Order: table }, allowAdd: false } }
  expect(parseLayout(layout, ['items', 'price'], source)).toBeUndefined()
  source.fields.items = { ...source.fields.items, relation: 'many', multiple: true, targets: ['Order'] }
  expect(parseLayout(layout, ['items', 'price'], source)).toEqual(layout)
  expect(relationColumns(source, table)).toMatchObject({ columns: ['price'], widths: { price: 250 } })
  expect(relationColumns(source).columns).toEqual(['title', 'price', 'items'])
  table.columns = ['price', 'price']
  expect(parseLayout(layout, ['items', 'price'], source)).toBeUndefined()
})

it('hides missing shared choices without changing stored keys and restores the current translation', () => {
  const values = { stage: 'review', multiple: ['draft', 'review'] }
  const snapshot = structuredClone(values)
  const source = { kind: 'catalog', catalogId: '6cfddd1b-6406-44dc-bef9-8ee2a3ce06c8' }
  const single = { ...field, type: 'enum', attributes: [{ key: 'stage', role: 'value', kind: 'text', sortable: true }],
    settings: { optionSource: source, options: ['draft'] } }
  const multi = { ...single, type: 'multi_enum', multiple: true }
  expect(display(single, values)).toBe('')
  expect(display(multi, values, 'multiple')).toBe('draft')
  const options = ['draft', { key: 'review', label: 'Review', labels: { ru: 'Новая проверка' }, icon: 'eye', color: 'rose' }]
  const restored = translateSchema({ revision: 'r', maxHops: 2, object: 'Order', fields: {
    stage: { ...single, settings: { ...single.settings, options } },
  } }, 'ru').fields.stage
  expect(display(restored, values)).toBe('Новая проверка')
  expect(display({ ...restored, multiple: true }, values, 'multiple')).toBe('draft, Новая проверка')
  expect(values).toEqual(snapshot)
})

it('separates schedule display from filterable attributes even when a user field is named schedule', () => {
  const part = (key: string) => ({
    type: 'date', create: true, update: true, multiple: false, componentOnly: true,
    attributes: [{ key, role: 'value', kind: 'date', sortable: true, operators: ['gte'] }],
  })
  const raw = recordSchema.parse({ object: 'Order', revision: 'r', maxHops: 1,
    schedule: { start: 'pickup', end: 'delivery', deadline: 'denied' },
    fields: { pickup: part('pickup'), delivery: part('delivery'), schedule: { ...part('schedule'), componentOnly: false } },
  })
  const model = translateSchema(raw, 'ru')
  const key = scheduleKey(model)!
  expect(key).not.toBe('schedule')
  expect(model.fields[key]).toMatchObject({ type: 'schedule', attributes: [], settings: { label: 'Сроки' } })
  const i18n = createI18n(['ru'])
  applyTranslations(i18n, { ru: { 'tasks.quickDates': 'Расписание' } })
  try {
    expect(translateSchema(raw, 'ru').fields[key].settings?.label).toBe('Расписание')
  } finally {
    applyTranslations(i18n)
  }
  expect(listFields(model)).toEqual([key, 'schedule'])
  expect(valueFields(model)).toEqual(['pickup', 'delivery', 'schedule'])
  expect([...attributes(model).keys()]).toEqual(['pickup', 'delivery', 'schedule'])
  expect(layoutFields(describeLayout(model))).toEqual(['schedule'])
  expect(displayKeys(model, ['delivery', 'schedule', 'pickup', key])).toEqual([key, 'schedule'])
  expect(relationColumns(model, { columns: ['pickup', 'schedule', 'delivery'] }).columns).toEqual([key, 'schedule'])
  expect(displayProjection([key, 'pickup'], model)).toEqual({ fields: ['pickup', 'delivery'] })
  expect(listFields(translateSchema(model, 'en'))).toEqual([key, 'schedule'])
  const values = { pickup: '2026-03-01', delivery: '2026-03-02' }
  const visible = displayValues({ values, ruleStates: { delivery: { visible: false } } }, key, model.fields[key])
  expect(scheduleText(model.fields[key].schedule!, visible, 'ru', 'UTC')).toBe('Начало 01.03.2026')
})

it('formats all-day intervals, milestones and deadlines without changing date-only calendar days', () => {
  const parts = { start: 'from', end: 'to', deadline: 'due', allDay: 'day' }
  const render = (from: string, to: string) => scheduleText(parts, { from, to, day: true, due: '2026-03-10' },
    'ru', 'America/New_York')
  expect(render('2026-03-08', '2026-03-09')).toBe('08.03.2026 – 09.03.2026 · Дедлайн 10.03.2026')
  expect(render('2026-03-08T05:00:00Z', '2026-03-09T04:00:00Z')).toBe('08.03.2026 · Дедлайн 10.03.2026')
  expect(render('2026-03-08T05:00:00Z', '2026-03-08T05:00:00Z')).toBe('08.03.2026 · Дедлайн 10.03.2026')
  expect(scheduleText(parts, { from: '2026-06-02T03:00:01Z', to: '2026-06-02T05:00:00Z' },
    'ru', 'Europe/Moscow')).toBe('02.06.2026, 06:00:01 – 08:00')
})

it('keeps original field defaults and authored captions separate from published text', () => {
  const i18n = createI18n(['en'])
  applyTranslations(i18n, { en: { 'tasks.field.name': 'Subject' } })
  try {
    expect(localizedFieldCaption('Task', 'name', 'en', 'Name', undefined)).toBe('Subject')
    expect(localizedFieldCaption('Task', 'name', 'en', 'Custom', undefined)).toBeUndefined()
    expect(localizedFieldCaption('Task', 'name', 'en', 'Name', undefined, false, false, true)).toBe('Name')
  } finally {
    applyTranslations(i18n)
  }
})
