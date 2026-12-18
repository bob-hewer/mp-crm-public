import { fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it } from 'vitest'
import builder from './Builder.stories'
import { canGroupBoard, creationTypes, normalizeViewBindings } from './builder-model'

const Example = builder.component

it('preserves saved single-choice Kanban bindings, including extensible catalogs', () => {
  expect(canGroupBoard({ type: 'boolean' })).toBe(false)
  expect(canGroupBoard({ type: 'multi_enum' })).toBe(false)
  expect(canGroupBoard({ type: 'enum', settings: { allowCustomOptions: true } })).toBe(true)
  expect(canGroupBoard({ type: 'enum' })).toBe(true)
})

it('drops incompatible field bindings on disabled views and keeps the remaining dates', () => {
  const fields = { phase: { type: 'multi_enum' },
    from: { type: 'datetime', settings: { archived: true } }, due: { type: 'datetime' } }
  const settings = { kanbanEnabled: false, kanbanField: 'phase', kanbanCreateInOptions: ['a'],
    calendarEnabled: false, scheduleStartField: 'from', taskDeadlineField: 'due' }
  normalizeViewBindings({ fields, settings })
  expect(settings).toEqual({ kanbanEnabled: false, calendarEnabled: false, taskDeadlineField: 'due' })
})

it('groups related field types and keeps contact channels and links out of Add field', () => {
  const keys = ['short_text', 'long_text', 'multi_phone', 'email', 'phone', 'multi_email', 'contact', 'multi_contact',
    'relation', 'relation_many', 'parent', 'string_array', 'checklist', 'enum', 'multi_enum', 'url', 'multi_url']
  const types = keys.map(key => ({ key, instanceOpen: true }))
  expect(creationTypes(types, false)).toEqual(['short_text', 'string_array', 'checklist', 'long_text', 'email', 'multi_email',
    'phone', 'multi_phone', 'url', 'multi_url', 'enum', 'multi_enum'])
  expect(creationTypes(types, true)).toEqual(['relation', 'relation_many', 'parent'])
  expect(creationTypes([{ key: 'checklist', instanceOpen: false }], false)).toEqual([])
})

it('offers standalone calendar dates and locks Calendar while Tasks is enabled', async () => {
  render(<Example {...builder.args} />)
  const history = screen.getByRole('switch', { name: 'История' })
  expect(history).toBeChecked()
  fireEvent.click(history)
  expect(history).not.toBeChecked()
  const priority = screen.getByRole('switch', { name: 'Приоритет' })
  expect(priority).not.toBeChecked()
  fireEvent.click(priority)
  expect(priority).toBeChecked()
  fireEvent.click(priority)
  expect(priority).not.toBeChecked()
  const calendar = screen.getByRole('switch', { name: 'Календарь' })
  const tasks = screen.getByRole('switch', { name: 'Задачи' })
  const appearance = screen.getByRole('group', { name: 'Цвет и значок' })
  expect(appearance.parentElement).toHaveClass('w-fit')
  expect(appearance.children).toHaveLength(2)
  for (const segment of appearance.children) expect(segment).toHaveClass('w-control-md')
  expect(screen.getByRole('textbox', { name: 'Описание объекта' }).tagName).toBe('TEXTAREA')
  const description = screen.getByRole('switch', { name: 'Описание' })
  expect(description).not.toBeChecked()
  fireEvent.click(description)
  expect(description).toBeChecked()
  const checklist = screen.getByRole('switch', { name: 'Чек-лист' })
  expect(checklist).not.toBeChecked()
  fireEvent.click(checklist)
  expect(checklist).toBeChecked()
  expect(description).toBeChecked()
  expect(screen.queryByRole('combobox', { name: 'Поле канбана' })).toBeNull()
  expect(screen.queryByRole('switch', { name: 'Канбан' })).toBeNull()
  expect(calendar).not.toBeChecked()
  fireEvent.click(tasks)
  expect(calendar).toBeChecked()
  expect(calendar).toBeDisabled()
  expect(screen.getByRole('combobox', { name: 'Начало' })).toHaveTextContent('scheduleStart')
  expect(screen.getByRole('combobox', { name: 'Срок' })).toHaveTextContent('scheduleDeadline')
  fireEvent.click(tasks)
  expect(calendar).toBeEnabled()
  expect(calendar).toBeChecked()
  fireEvent.click(calendar)
  expect(screen.queryByRole('combobox', { name: 'Срок' })).toBeNull()
  fireEvent.click(calendar)
  expect(screen.getByRole('combobox', { name: 'Начало' })).not.toHaveTextContent('scheduleStart2')
  expect(tasks).not.toBeChecked()
})

it('uses the catalog editor inside the Russian multienum dialog and commits only on Apply', async () => {
  const user = userEvent.setup()
  render(<Example {...builder.args} screen="multi_enum" />)
  const dialog = within(await screen.findByRole('dialog'))
  const boxes = dialog.getAllByRole('textbox')
  expect(boxes[0]).toHaveAccessibleName('Ключ поля')
  expect(boxes[1]).toHaveAccessibleName('Название поля')
  expect(boxes[2].tagName).toBe('TEXTAREA')
  expect(dialog.getByRole('combobox', { name: 'Тип поля' })).toHaveTextContent('Мультисписок')
  const switches = dialog.getAllByRole('switch')
  const common = ['Обязательное поле', 'Приватное поле', 'Скрытое поле', 'Показывать в ленте']
  common.forEach((label, index) => expect(switches[index]).toHaveAccessibleName(label))
  fireEvent.change(boxes[0], { target: { value: 'priority' } })
  fireEvent.change(boxes[1], { target: { value: 'Приоритет' } })
  await user.click(dialog.getByRole('combobox', { name: 'Справочник' }))
  await user.click(await screen.findByRole('option', { name: 'Приоритет' }))
  expect(dialog.getByDisplayValue('medium')).toHaveAttribute('readonly')
  const value = dialog.getAllByRole('textbox', { name: 'Значение' }).at(-1)!
  fireEvent.change(dialog.getAllByRole('textbox', { name: 'Ключ варианта' }).at(-1)!, { target: { value: 'lowPriority' } })
  fireEvent.change(value, { target: { value: 'Низкий' } })
  expect(dialog.getByRole('button', { name: 'Применить изменения' })).toBeDisabled()
  fireEvent.keyDown(value, { key: 'Enter' })
  fireEvent.click(dialog.getByRole('switch', { name: 'Приватное поле' }))
  fireEvent.click(dialog.getByRole('switch', { name: 'Разрешить добавлять пользовательские варианты' }))
  await user.click(dialog.getByRole('button', { name: 'Применить изменения' }))
  await user.click(await screen.findByRole('button', { name: 'Добавить поле' }))
  expect(await screen.findByDisplayValue('lowPriority')).toHaveAttribute('readonly')
  expect(screen.getByDisplayValue('Низкий')).toBeVisible()
  expect(screen.getByRole('switch', { name: 'Приватное поле' })).toBeChecked()
})
