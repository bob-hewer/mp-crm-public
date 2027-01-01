import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { CrmField, type FieldControl } from '../CrmField'
import { RelationCollection, type RelationRecord } from '../RelationControl'
import { FieldSet } from '../field-presentation'
import { defaultAppearance } from '../control-appearance'
import { CardPriority, type Priority } from './CardPriority'
import { CardTags } from './CardTags'

function Tags({ create, change, control }: {
  create?: (name: string) => void
  change: (ids: string[]) => void
  control?: FieldControl
}) {
  const [options, setOptions] = useState([{ id: 'a', name: 'Design' }, { id: 'b', name: 'Delivery' }, { id: 'c', name: 'Review' }])
  const [value, setValue] = useState(['a'])
  return (
    <CardTags control={control} locale="en" dark={false} options={options} value={value}
      onCreate={name => {
        create?.(name)
        const tag = { name, id: 'new' }
        setOptions([...options, tag])
        return tag
      }}
      onChange={next => { change(next); setValue(next) }} />
  )
}

it('links the exact existing tag on Enter, excludes duplicates and unlinks by identity', async () => {
  const user = userEvent.setup()
  const create = vi.fn()
  const change = vi.fn()
  render(<Tags create={create} change={change} />)
  await user.click(screen.getByRole('button', { name: 'Add tag' }))
  expect(screen.getByRole('combobox')).toHaveFocus()
  await user.keyboard(' dESIGN {Enter}')
  expect(change).not.toHaveBeenCalled()
  expect(create).not.toHaveBeenCalled()
  await user.clear(screen.getByRole('combobox'))
  await user.keyboard('delivery{Enter}')
  expect(change).toHaveBeenLastCalledWith(['a', 'b'])
  expect(create).not.toHaveBeenCalled()
  const input = screen.getByRole('combobox')
  expect(input).toHaveFocus()
  expect(input).toHaveValue('')
  expect(screen.getAllByRole('option').map(item => item.textContent)).toEqual(['Review'])
  await user.click(screen.getByRole('option', { name: 'Review' }))
  expect(change).toHaveBeenLastCalledWith(['a', 'b', 'c'])
  expect(input).toHaveFocus()
  expect(input).toHaveAttribute('aria-expanded', 'true')
  expect(screen.queryAllByRole('option')).toHaveLength(0)
  await user.keyboard('{Escape}')
  expect(screen.getByRole('button', { name: 'Add tag' })).toHaveFocus()
  await user.click(screen.getByRole('button', { name: 'Remove tag Design' }))
  expect(change).toHaveBeenLastCalledWith(['b', 'c'])
})

it('creates a new tag from a trimmed partial match and lets the user choose a suggestion instead', async () => {
  const user = userEvent.setup()
  const create = vi.fn()
  const change = vi.fn()
  render(<Tags create={create} change={change} />)
  await user.click(screen.getByRole('button', { name: 'Add tag' }))
  await user.keyboard('  Del  ')
  expect(await screen.findByRole('option', { name: 'Delivery' })).toBeVisible()
  await user.keyboard('{Enter}')
  expect(create).toHaveBeenCalledExactlyOnceWith('Del')
  expect(change).toHaveBeenLastCalledWith(['a', 'new'])
  await user.click(screen.getByRole('button', { name: 'Add tag' }))
  await user.keyboard('liv')
  await user.click(await screen.findByRole('option', { name: 'Delivery' }))
  expect(change).toHaveBeenLastCalledWith(['a', 'new', 'b'])
  expect(create).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('combobox')).toHaveValue('')
  expect(await screen.findByRole('option', { name: 'Review' })).toBeVisible()
  await user.click(document.body)
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
})

it('supports arrows, Enter and Escape without submitting the card', async () => {
  const user = userEvent.setup()
  const submit = vi.fn()
  const change = vi.fn()
  render(<form onSubmit={event => { event.preventDefault(); submit() }}><Tags change={change} /></form>)
  const add = screen.getByRole('button', { name: 'Add tag' })
  expect(add).toHaveClass('border-border', 'bg-input/30', 'hover:text-foreground')
  add.focus()
  await user.keyboard('{Enter}xyz{Escape}')
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
  expect(change).not.toHaveBeenCalled()
  await user.keyboard('{Enter}liv{ArrowDown}{Enter}')
  expect(change).toHaveBeenCalledExactlyOnceWith(['a', 'b'])
  expect(submit).not.toHaveBeenCalled()
})

it('uses the priority pill as the Select trigger and defaults to normal without a fourth empty option', async () => {
  const user = userEvent.setup()
  function PriorityField() {
    const [value, setValue] = useState<Priority>(null)
    return <CardPriority value={value} onChange={setValue} locale="ru" dark />
  }
  render(<PriorityField />)
  const trigger = screen.getByRole('combobox', { name: 'Приоритет' })
  expect(trigger.querySelector('.tag-frame')).toHaveTextContent('Обычный')
  expect(trigger.querySelector('.tag-frame svg')).toBeInTheDocument()
  await user.tab()
  await user.keyboard('{Enter}')
  const high = await screen.findByRole('option', { name: 'Высокий' })
  expect(high.querySelector('.tag-frame')).toHaveClass('rounded-full')
  expect(screen.getAllByRole('option').map(node => node.textContent)).toEqual(['Обычный', 'Средний', 'Высокий'])
  await user.click(high)
  await waitFor(() => expect(trigger).toHaveTextContent('Высокий'))
  await user.click(trigger)
  await user.click(await screen.findByRole('option', { name: 'Обычный' }))
  await waitFor(() => expect(trigger).toHaveTextContent('Обычный'))
})

it('keeps an empty or already assigned name from submitting a form', async () => {
  const user = userEvent.setup()
  const submit = vi.fn()
  const change = vi.fn()
  render(
    <form onSubmit={event => { event.preventDefault(); submit() }}>
      <Tags change={change} />
      <button type="submit">Save</button>
    </form>,
  )
  await user.click(screen.getByRole('button', { name: 'Add tag' }))
  await user.keyboard('   {Enter}Design{Enter}')
  expect(change).not.toHaveBeenCalled()
  expect(submit).not.toHaveBeenCalled()
  await user.tab()
  expect(screen.getByRole('button', { name: 'Save' })).toHaveFocus()
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
})

it('accepts a tag inside a card field and lets Escape dismiss only the next entry', async () => {
  const user = userEvent.setup()
  const create = vi.fn()
  const change = vi.fn()
  const { container } = render(
    <FieldSet layout="linear" stretch>
      <CrmField label="Tags" fieldType="multi_enum" dark={false}>
        {control => <Tags create={create} change={change} control={control} />}
      </CrmField>
    </FieldSet>,
  )
  const field = container.querySelector('[data-field-type="multi_enum"]')
  const add = () => screen.getByRole('button', { name: 'Add tag' })
  await user.click(add())
  expect(field).toHaveAttribute('data-field-mode', 'edit')
  await user.keyboard('Print{Enter}')
  expect(create).toHaveBeenCalledExactlyOnceWith('Print')
  expect(change).toHaveBeenCalledExactlyOnceWith(['a', 'new'])
  expect(field).toHaveAttribute('data-field-mode', 'view')
  expect(add()).toHaveFocus()
  await user.keyboard('{Enter}Other{Escape}')
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument()
  expect(screen.getByText('Print')).toBeVisible()
  expect(add()).toHaveFocus()
  expect(field).toHaveAttribute('data-field-mode', 'view')
  expect(change).toHaveBeenCalledTimes(1)
})

it.each([false, true])('filters, renames and recolors selected tags without changing membership (compact %s)', async compact => {
  const user = userEvent.setup()
  const change = vi.fn()
  const filter = vi.fn()
  const edit = vi.fn()
  const close = vi.fn()
  const options = [{ id: 'a', name: 'Art', labels: { en: 'Design', ru: 'Макет' }, color: 'green' },
    { id: 'b', name: 'Delivery', color: 'orange' }, { id: 'c', name: 'Archived', active: false },
    { id: 'd', name: 'ΟΣ (A+B)' }]
  render(<div onKeyDown={event => { if (event.key === 'Escape') close() }}>
    <CrmField label="Tags" fieldType="multi_enum" dark={false}>
      {control => <CardTags control={control} locale="en" dark={false} options={options} value={['a', 'b']}
        compact={compact} onTagClick={filter} onTagEdit={edit} onChange={change} />}
    </CrmField>
  </div>)
  const tag = () => screen.getByRole('button', { name: 'Delivery' })
  expect(tag()).toHaveClass('cursor-pointer')
  expect(tag().closest('.tag-frame')).toHaveStyle({ '--opacity-action-normal-stroke': '25%' })
  await user.click(tag())
  expect(filter).toHaveBeenCalledExactlyOnceWith('b')

  async function rename() {
    await user.pointer({ target: tag(), keys: '[MouseRight]' })
    await user.click(await screen.findByRole('menuitem', { name: 'Rename' }))
    const input = screen.getByRole('textbox', { name: 'Tag name' })
    expect(input).toHaveFocus()
    expect(input).toHaveValue('Delivery')
    expect(input).toHaveClass('field-sizing-content', 'text-inherit')
    expect(input.closest('.tag-frame')).toHaveClass(compact ? 'text-[length:var(--text-11px)]' : 'text-xs',
      'text-action-normal-ink/(--opacity-action-normal-ink)')
    return input
  }
  const editor = await rename()
  for (const duplicate of [' aRT ', 'deSIGN', '  маКет ', 'archived', 'ος (a+b)', 'οσ (a+b)']) {
    await user.clear(editor)
    await user.keyboard(duplicate + '{Enter}')
    expect(editor).toHaveFocus()
    expect(editor).toHaveAccessibleDescription(/A tag with this name already exists/)
    expect(editor).toHaveAttribute('aria-invalid', 'true')
    expect(edit).not.toHaveBeenCalled()
  }
  await user.keyboard('{Escape}')
  expect(tag()).toBeVisible()
  expect(close).not.toHaveBeenCalled()
  expect(edit).not.toHaveBeenCalled()
  const retry = await rename()
  await user.keyboard('art{Enter}')
  await user.tab()
  expect(edit).not.toHaveBeenCalled()
  await user.click(retry)
  await user.clear(retry)
  await user.keyboard('  Production  {Enter}')
  expect(edit).toHaveBeenCalledExactlyOnceWith('b', { name: 'Production' })
  await user.pointer({ target: tag(), keys: '[MouseRight]' })
  await user.hover(await screen.findByRole('menuitem', { name: 'Color' }))
  expect(await screen.findByRole('menuitemradio', { name: 'orange' })).toHaveAttribute('aria-checked', 'true')
  screen.getByRole('menuitemradio', { name: 'red' }).focus()
  await user.keyboard('{Enter}')
  expect(edit).toHaveBeenLastCalledWith('b', { color: 'red' })
  expect(change).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Remove tag Design' }))
  expect(filter).toHaveBeenCalledTimes(1)
  expect(change).toHaveBeenCalledExactlyOnceWith(['b'])
})

it('keeps tag filtering independent of catalog permissions and preserves an external rename on blur', async () => {
  const user = userEvent.setup()
  const edit = vi.fn()
  const filter = vi.fn()
  const row = (name: string, editable = false) => <CardTags readOnly locale="en" dark value={['a']}
    options={[{ id: 'a', name }]} onTagClick={filter} onTagEdit={editable ? edit : undefined} onChange={vi.fn()} />
  const { rerender } = render(row('Design'))
  const tag = () => screen.getByRole('button', { name: 'Design' })
  await user.click(tag())
  expect(filter).toHaveBeenCalledExactlyOnceWith('a')
  await user.pointer({ target: tag(), keys: '[MouseRight]' })
  expect(screen.queryByRole('menu')).toBeNull()
  expect(screen.queryByRole('button', { name: /Remove tag/ })).toBeNull()
  rerender(row('Design', true))
  await user.pointer({ target: tag(), keys: '[MouseRight]' })
  await user.click(await screen.findByRole('menuitem', { name: 'Rename' }))
  rerender(row('Review', true))
  expect(screen.getByRole('textbox', { name: 'Tag name' })).toHaveValue('Design')
  await user.tab()
  expect(screen.getByRole('button', { name: 'Review' })).toBeVisible()
  expect(edit).not.toHaveBeenCalled()
})

it('preserves closed members in the pill presentation and respects required and read-only relations', async () => {
  const user = userEvent.setup()
  const hidden = { label: 'Closed', canOpen: false as const }
  const member = { id: 'a', label: 'A', canOpen: true }
  const next = { id: 'b', label: 'B', canOpen: true }
  const onValuesChange = vi.fn()
  const props = {
    appearance: defaultAppearance, label: 'Tags', presentation: 'pills' as const,
    records: [member, next], values: [member, hidden], onValuesChange,
    removeLabel: (name: string) => 'Remove ' + name,
    renderAdd: (candidates: readonly RelationRecord[], add: (value: RelationRecord) => void) =>
      candidates.map(record => <button key={record.id} onClick={() => add(record)}>Add {record.label}</button>),
  }
  const { rerender } = render(<RelationCollection {...props} />)
  expect(screen.getByText('Closed')).toBeVisible()
  expect(screen.queryByRole('button', { name: 'Remove Closed' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Add A' })).toBeNull()
  await user.click(screen.getByRole('button', { name: 'Add B' }))
  expect(onValuesChange).toHaveBeenLastCalledWith([member, hidden, next])
  await user.click(screen.getByRole('button', { name: 'Remove A' }))
  expect(onValuesChange).toHaveBeenLastCalledWith([hidden])
  rerender(<RelationCollection {...props} values={[member]} required />)
  expect(screen.queryByRole('button', { name: 'Remove A' })).toBeNull()
  rerender(<RelationCollection {...props} disabled />)
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<RelationCollection {...props} readOnly />)
  expect(screen.queryByRole('button')).toBeNull()
})
