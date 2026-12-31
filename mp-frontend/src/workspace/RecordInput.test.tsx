import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { Editor } from '@tiptap/react'
import userEvent from '@testing-library/user-event'
import { afterEach, expect, it, vi } from 'vitest'
import type { RecordValues } from '../records'
import { RecordFields } from '../ui/field-edit'
import { FieldSet } from '../ui/field-presentation'
import { RecordInput } from './RecordInput'
import { PreferencesContext, resolvePreferences } from './preferences'
import { translateSchema, type FieldInfo } from './schema'

const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
const row = { object: 'Order', id, version: 4, values: { amount: '11.00', unit: 'EUR' } }
const field: FieldInfo = { type: 'currency', create: true, update: true, multiple: false,
  settings: { label: 'Price', precision: 2 },
  attributes: [
    { key: 'amount', role: 'value', kind: 'decimal', sortable: true },
    { key: 'unit', role: 'currency', kind: 'text', sortable: false },
  ],
}
const props = { name: 'price', field, dark: false, csrfToken: 'test', row }
const edit = (value: string) => fireEvent.change(screen.getByRole('textbox'), { target: { value } })
const commit = () => fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' })

afterEach(() => vi.unstubAllGlobals())

const office: FieldInfo = { type: 'contact', create: true, update: true, multiple: false,
  settings: { label: 'Office' },
  attributes: [
    { key: 'officeKind', role: 'kind', kind: 'text', sortable: true },
    { key: 'officeValue', role: 'value', kind: 'text', sortable: true },
    { key: 'officeLabel', role: 'label', kind: 'text', sortable: true },
  ],
}
const officeValues = { officeKind: 'email', officeValue: 'hello@example.org', officeLabel: 'Work' }
const copy = { copy: 'Copy', copied: 'Done', failed: 'Failed' }

const steps: FieldInfo = { type: 'checklist', create: true, update: true, multiple: true,
  settings: { label: 'Steps' },
  attributes: [
    { key: 'stepsText', role: 'text', kind: 'text', sortable: false },
    { key: 'stepsChecked', role: 'checked', kind: 'boolean', sortable: false },
  ],
}

it('keeps checkmarks in a checklist draft, skips empty items and omits per-item copy', async () => {
  const change = vi.fn()
  const invalid = vi.fn()
  const user = userEvent.setup()
  const checked = { text: 'Call', checked: true }
  render(<FieldSet locale="en" copy={copy}>
    <RecordInput {...props} name="steps" field={{ ...steps, settings: { ...steps.settings, maxItems: 2 } }}
      row={{ ...row, values: { steps: [checked] } }} mode="create" onChange={change} onInvalid={invalid} />
  </FieldSet>)
  expect(screen.getByRole('checkbox', { name: 'Call' })).toBeChecked()
  expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  const entry = screen.getByPlaceholderText('Add an item')
  await user.type(entry, '    {Enter}')
  expect(screen.getAllByRole('checkbox')).toHaveLength(1)
  await user.type(entry, 'Email{Enter}')
  expect(change).toHaveBeenLastCalledWith({ steps: [checked, { text: 'Email', checked: false }] })
  await user.type(entry, 'Extra{Enter}')
  expect(invalid).toHaveBeenLastCalledWith('steps', expect.any(String))
  expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  await user.keyboard('{Escape}')
  expect(invalid).toHaveBeenLastCalledWith('steps', undefined)
  expect(entry).toHaveValue('')
  await user.click(screen.getByRole('button', { name: 'Remove Steps 1' }))
  expect(change).toHaveBeenLastCalledWith({ steps: [{ text: 'Email', checked: false }] })
})

it('preserves the checked state without offering mutation for a read-only checklist', () => {
  render(<FieldSet locale="en" copy={copy}>
    <RecordInput {...props} name="steps" field={{ ...steps, update: false }} mode="saved"
      row={{ ...row, values: { steps: [{ text: 'Call', checked: true }] } }} />
  </FieldSet>)
  const item = screen.getByRole('checkbox', { name: 'Call' })
  expect(item).toBeChecked()
  expect(item).toBeDisabled()
  expect(screen.getByRole('textbox')).toBeDisabled()
  expect(screen.queryByPlaceholderText('Add an item')).toBeNull()
  expect(screen.queryByRole('button')).toBeNull()
})

const description: FieldInfo = { type: 'rich_text', create: true, update: true, multiple: false,
  settings: { label: 'Description' },
  attributes: [{ key: 'body', role: 'value', kind: 'json', sortable: false }],
}

function documentValue(text: string) {
  return { schemaVersion: 1, doc: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text }] },
  ] } }
}

it('keeps the description editable without a caption or frame, commits on blur and isolates record changes', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ id, version: 5, values: { body: documentValue('Saved') } }))
  vi.stubGlobal('fetch', fetch)
  const view = (body: RecordValues[string], version = 4, record = id) => {
    const snapshot = { ...row, version, id: record, values: { body } }
    return <FieldSet locale="en" copy={copy}>
      <RecordFields object="Order" csrfToken="test" snapshot={snapshot} error="error" conflict="conflict">
        <RecordInput {...props} name="description" field={description} row={snapshot} mode="saved" cardDescription />
      </RecordFields>
    </FieldSet>
  }
  const { rerender } = render(view(null))
  const input = await screen.findByRole('textbox', { name: 'Description' })
  expect(input).toHaveAttribute('contenteditable', 'true')
  expect(input.closest('.control-frame')).toBeNull()
  expect(screen.queryByText('Description')).toBeNull()
  expect(screen.getByText('Write something or type / to choose a block')).toBeVisible()
  expect(screen.queryByRole('group', { name: 'Formatting' })).toBeNull()
  expect(screen.queryByLabelText('Move block')).toBeNull()
  const editor = 'editor' in input && input.editor
  if (!(editor instanceof Editor)) throw Error('Document editor missing')
  act(() => { input.focus() })
  expect(input.closest('.control-frame')).toBeNull()
  expect(screen.getByRole('group', { name: 'Formatting' })).toBeVisible()
  expect(screen.getByLabelText('Move block')).toBeInTheDocument()
  const configure = vi.spyOn(editor, 'setOptions')
  for (const char of 'Cancelled') act(() => { editor.commands.insertContent(char) })
  expect(input).toHaveTextContent('Cancelled')
  expect(configure).not.toHaveBeenCalled()
  expect(screen.queryByText('Write something or type / to choose a block')).toBeNull()
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(await screen.findByText('Write something or type / to choose a block')).toBeVisible()
  expect(fetch).not.toHaveBeenCalled()
  act(() => {
    input.focus()
    editor.commands.insertContent('Saved')
    input.blur()
  })
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ version: 4, values: { body: documentValue('Saved') } })
  act(() => {
    input.focus()
    editor.commands.insertContent(' again')
  })
  rerender(view(documentValue('Saved'), 5))
  expect(screen.getByRole('textbox')).toBe(input)
  expect(input).toHaveTextContent('Saved again')
  fireEvent.keyDown(input, { key: 'Escape' })
  rerender(view(documentValue('Other'), 1, '439d64f1-2432-4453-a3ba-911d5c9ca0cd'))
  expect(await screen.findByRole('textbox')).toHaveTextContent('Other')
  expect(fetch).toHaveBeenCalledOnce()
})

it('preserves readable formatting without exposing edits when description is locked or unsupported', async () => {
  const marked = (type: string) => ({ schemaVersion: 1, doc: { type: 'doc', content: [
    { type: 'paragraph', content: [{ type: 'text', text: 'Locked', marks: [{ type }] }] },
  ] } })
  const { rerender } = render(<RecordInput {...props} name="description" field={{ ...description, update: false }}
    row={{ ...row, values: { body: marked('bold') } }} mode="saved" cardDescription />)
  const input = await screen.findByRole('textbox', { name: 'Description' })
  expect(input).toHaveAttribute('contenteditable', 'false')
  expect(input).toHaveAttribute('aria-readonly', 'true')
  expect(input.querySelector('strong')).toHaveTextContent('Locked')
  expect(screen.queryByRole('button')).toBeNull()
  rerender(<RecordInput {...props} name="description" field={description}
    row={{ ...row, values: { body: marked('link') } }} mode="saved" cardDescription />)
  expect(screen.getByText('Locked').closest('[data-description-text]')).toBeVisible()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('uses the field phone region only while it is available and keeps other numbers editable', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  const phone = { ...office, type: 'phone', attributes: [office.attributes[1]], settings: { label: 'Office', defaultCountry: 'KZ' } }
  const view = (availableCountries: string[]) => <PreferencesContext value={resolvePreferences({
    canManage: false, workspace: { revision: 1, formatVersion: 1, values: { availableCountries, defaultCountry: 'RU' } },
    personal: { revision: 0, values: {} },
  })}>
    <FieldSet locale="en" copy={copy}>
      <RecordInput {...props} name="office" field={phone} row={{ ...row, values: {} }} mode="create" onChange={change} />
    </FieldSet>
  </PreferencesContext>
  const { rerender } = render(view([]))
  const input = screen.getByRole('textbox', { name: 'Office' })
  await user.click(input)
  const country = screen.getByRole('combobox', { name: 'Country' })
  expect(country).toHaveAttribute('aria-description', 'Kazakhstan +7')
  rerender(view(['RU', 'DE']))
  expect(country).toHaveAttribute('aria-description', 'Russia +7')
  expect(change).not.toHaveBeenCalled()
  await user.type(input, '+77771234567')
  expect(country).toHaveAttribute('aria-description', 'Kazakhstan +7')
  expect(change).toHaveBeenLastCalledWith({ officeValue: '+77771234567' })
  await user.click(country)
  expect(screen.getAllByRole('option')).toHaveLength(2)
  expect(screen.queryByRole('option', { name: 'Kazakhstan +7' })).toBeNull()
  await user.click(screen.getByRole('option', { name: 'Germany +49' }))
  expect(country).toHaveTextContent('+49')
})

it('keeps phone display blank until there are subscriber digits and restores the default country on focus', async () => {
  const user = userEvent.setup()
  const change = vi.fn()
  const phone = { ...office, type: 'phone', attributes: [office.attributes[1]] }
  const renderPhone = (officeValue: string, displayFormat?: string) =>
    <PreferencesContext.Provider value={{ ...resolvePreferences(), defaultCountry: 'RU', displayFormat: 'compact' }}>
      <FieldSet locale="en" layout="linear" copy={copy}>
        <RecordInput {...props} name="office" field={{ ...phone, settings: displayFormat ? { ...phone.settings, displayFormat } : phone.settings }}
          row={{ ...row, values: { officeValue } }} mode="create" onChange={change} />
      </FieldSet>
    </PreferencesContext.Provider>
  const { rerender } = render(renderPhone(''))
  const input = screen.getByRole('textbox', { name: 'Office' })
  expect(input).toHaveValue('')
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  await user.click(input)
  expect(screen.getByRole('combobox')).toHaveTextContent('+7')
  expect(input).toHaveFocus()
  await user.keyboard('{Escape}')
  rerender(renderPhone('+7'))
  expect(input).toHaveValue('')
  expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  rerender(renderPhone('+12025550129'))
  expect(input).toHaveValue('+12025550129')
  const width = () => input.closest('[data-control-group]')!.parentElement!.style.width
  const compact = width()
  expect(compact).toContain('12ch')
  expect(input.parentElement!.querySelector('[data-copy-field]')).toBe(screen.getByRole('button', { name: 'Copy' }))
  rerender(renderPhone('+12025550129', 'parentheses'))
  expect(input).toHaveValue('+1 (202) 555-0129')
  const formatted = width()
  expect(formatted).toContain('17ch')
  expect(formatted).not.toBe(compact)
  await user.click(input)
  expect(screen.getByRole('combobox')).toHaveTextContent('+1')
  expect(input).toHaveValue('202 555 0129')
  expect(width()).toBe(formatted)
  expect(change).not.toHaveBeenCalled()
})

it('keeps URL display links and editing separate, including after Escape', async () => {
  const user = userEvent.setup()
  const url = 'http://example.org/Mix'
  const renderUrl = (officeValue: string, editable = true) => <FieldSet locale="en" copy={copy}>
    <RecordInput {...props} name="office" field={{ ...office, type: 'url', create: editable, attributes: [office.attributes[1]] }}
      row={{ ...row, values: { officeValue } }} mode="create" />
  </FieldSet>
  const { rerender } = render(renderUrl('https://'))
  const input = screen.getByRole('textbox', { name: 'Office' })
  expect(input).toHaveValue('')
  expect(screen.queryByText('https://')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
  rerender(renderUrl(url))
  const link = screen.getByRole('link', { name: url })
  expect(link).toHaveAttribute('href', url)
  expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  link.addEventListener('click', event => event.preventDefault())
  await user.click(link)
  expect(link.closest('[data-field-mode]')).toHaveAttribute('data-field-mode', 'view')
  await user.click(input)
  expect(input).toHaveFocus()
  expect(screen.queryByRole('link')).toBeNull()
  expect(input).toHaveValue('example.org/Mix')
  expect(input).toHaveAttribute('aria-description', 'http://')
  await user.clear(input)
  await user.keyboard('{Escape}')
  expect(screen.getByRole('link', { name: url })).toBeVisible()
  rerender(renderUrl(url, false))
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByRole('link', { name: url })).toHaveAttribute('href', url)
  expect(screen.getByRole('button', { name: 'Copy' })).toBeVisible()
  for (const raw of ['javascript:alert(1)', 'ftp://example.org', 'https://user@example.org', 'https://']) {
    rerender(renderUrl(raw, false))
    expect(screen.queryByRole('link')).toBeNull()
  }
})

it.each(['contact', 'multi_contact', 'multi_phone'])('limits the %s phone picker without hiding saved digits', async type => {
  const user = userEvent.setup()
  const phone = '+33123456789'
  const values: RecordValues = type === 'contact' ? { officeKind: 'phone', officeValue: phone, officeLabel: '' } :
    { office: type === 'multi_phone' ? [phone] : [{ kind: 'phone', value: phone, label: '' }] }
  const field = { ...office, type, multiple: type !== 'contact', attributes: type === 'multi_phone' ? [office.attributes[1]] : office.attributes }
  render(<PreferencesContext value={{ ...resolvePreferences(), availableCountries: ['DE'], displayFormat: 'compact' }}>
    <FieldSet locale="en" copy={copy}>
      <RecordInput {...props} name="office" field={field} row={{ ...row, values }} mode="create" />
    </FieldSet>
  </PreferencesContext>)
  await user.click(screen.getByDisplayValue(phone))
  const country = screen.getAllByRole('combobox', { name: 'Country' })[0]
  expect(country).toHaveAttribute('aria-description', 'France +33')
  await user.click(country)
  expect(screen.getAllByRole('option')).toHaveLength(1)
  expect(screen.getByRole('option', { name: 'Germany +49' })).toBeVisible()
})

it('shows contact labels and applies the field or account phone format without exposing kind codes', () => {
  const phone = '+12025550129'
  const values = { officeKind: 'phone', officeValue: phone, officeLabel: 'Office',
    contacts: [{ kind: 'email', value: 'hello@example.org', label: 'Work' }, { kind: 'phone', value: phone, label: 'Home' }] }
  const contacts = { ...office, type: 'multi_contact', multiple: true, update: false, settings: { displayFormat: 'spaced' } }
  render(<PreferencesContext.Provider value={{ ...resolvePreferences(), displayFormat: 'compact' }}>
    <FieldSet locale="en" layout="linear">
      <RecordInput {...props} name="office" field={{ ...office, update: false }} row={{ ...row, values }} mode="saved" />
      <RecordInput {...props} name="contacts" field={contacts} row={{ ...row, values }} mode="saved" />
    </FieldSet>
  </PreferencesContext.Provider>)
  expect(screen.getByText('+12025550129 · Office')).toBeVisible()
  expect(screen.getByText('hello@example.org · Work, +1 202 555 0129 · Home')).toBeVisible()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it.each([
  ['label', officeValues.officeValue, officeValues.officeLabel],
  ['value', officeValues.officeLabel, officeValues.officeValue],
])('shows only the visible part of a contact when the schema withholds the %s', (role, visible, hidden) => {
  const partial = { ...office, attributes: office.attributes.filter(attr => attr.role !== role) }
  render(<RecordInput {...props} name="office" field={partial} row={{ ...row, values: officeValues }} mode="saved" />)
  expect(screen.getByText(visible)).toBeVisible()
  expect(screen.queryByText(hidden)).toBeNull()
  expect(screen.queryByRole('textbox')).toBeNull()
})

it.each(['linear', 'tile'] as const)('keeps the contact segments in the %s layout through edit and cancellation', async layout => {
  const change = vi.fn()
  const user = userEvent.setup()
  render(<FieldSet layout={layout} locale="en" copy={copy}>
    <RecordInput {...props} name="office" field={office} row={{ ...row, values: officeValues }} mode="create" onChange={change} />
  </FieldSet>)
  const address = screen.getByRole('textbox', { name: 'Office' })
  const note = screen.getByRole('textbox', { name: 'Contact label' })
  const group = screen.getByRole('group', { name: 'Office' })
  expect(group).toContainElement(address)
  expect(group).toContainElement(screen.getByRole('combobox', { name: 'Contact type' }))
  expect(group.contains(note)).toBe(layout === 'linear')
  expect(group).toContainElement(screen.getByRole('button', { name: 'Copy' }))
  await user.click(note)
  await user.click(screen.getAllByRole('button', { name: 'Clear' })[1])
  expect(note).toHaveValue('')
  expect(address).toHaveValue(officeValues.officeValue)
  expect(change).toHaveBeenLastCalledWith({ ...officeValues, officeLabel: '' })
  await user.keyboard('{Escape}')
  expect(note).toHaveValue(officeValues.officeLabel)
  expect(change).toHaveBeenLastCalledWith(officeValues)
})

it('retains a pasted website and contact label when the user changes the kind', async () => {
  const change = vi.fn()
  const user = userEvent.setup()
  render(<FieldSet locale="en">
    <RecordInput {...props} name="office" field={office} row={{ ...row, values: officeValues }} mode="admin" onChange={change} />
  </FieldSet>)
  fireEvent.change(screen.getByRole('textbox', { name: 'Office' }), { target: { value: 'example.org' } })
  await user.click(screen.getByRole('combobox', { name: 'Contact type' }))
  await user.click(screen.getByRole('option', { name: 'URL' }))
  expect(change).toHaveBeenLastCalledWith({ ...officeValues, officeKind: 'url', officeValue: 'https://example.org' })
})

it('shows a contact entry hint and keeps the kind selector and clear actions local to editing', async () => {
  const change = vi.fn()
  const user = userEvent.setup()
  const contacts = { ...office, type: 'multi_contact', multiple: true }
  const saved = { kind: 'email', value: 'first@example.org', label: 'First' }
  render(<FieldSet locale="en" copy={copy}>
    <RecordInput {...props} name="office" field={contacts} row={{ ...row, values: { office: [saved] } }} mode="create" onChange={change} />
  </FieldSet>)
  const entry = screen.getByPlaceholderText('Add a contact')
  expect(screen.getAllByRole('combobox')).toHaveLength(1)
  expect(screen.getAllByRole('button', { name: 'Copy' })).toHaveLength(1)
  await user.type(entry, 'A@EXAMPLE.ORG')
  expect(screen.getAllByRole('combobox')).toHaveLength(2)
  expect(change).toHaveBeenLastCalledWith({ office: [saved, { kind: 'email', value: 'A@example.org', label: '' }] })
  await user.click(screen.getAllByRole('button', { name: 'Clear' })[0])
  expect(change).toHaveBeenLastCalledWith({ office: [saved] })
})

it.each(['createdAt', 'updatedAt', 'formula'])('renders %s instants in the selected zone without changing ordinary text', type => {
  const raw = '2026-12-14T22:25:59.677007Z'
  const date = { type, create: false, update: false, multiple: false,
    attributes: [{ key: 'stamp', role: 'value', kind: 'datetime', sortable: true }] }
  const current = { ...row, values: { stamp: raw } }
  render(<PreferencesContext.Provider value={{ ...resolvePreferences(), timeZone: 'Europe/Moscow' }}>
    <FieldSet locale="ru">
      <RecordInput {...props} mode="saved" row={current} name="stamp" field={date} />
      <RecordInput {...props} mode="saved" row={current} name="note" field={{ ...date, type: 'short_text',
        attributes: [{ ...date.attributes[0], kind: 'text' }] }} />
    </FieldSet>
  </PreferencesContext.Provider>)
  expect(screen.getByText('15.12.2026, 01:25')).toBeVisible()
  expect(screen.getAllByText(raw)).toHaveLength(1)
})

const owner: FieldInfo = { type: 'relation', create: true, update: true, multiple: false,
  relation: 'one', targets: ['Person'], attributes: [
    { key: 'ownerId', role: 'id', kind: 'uuid', sortable: false },
    { key: 'ownerName', role: 'name', kind: 'text', sortable: false },
  ] }
const person = 'ce9100b6-47f4-4d37-b6ee-000000000001'

it('uses the projected candidate title and follows the selected card without posting display attributes', async () => {
  const open = vi.fn()
  const change = vi.fn()
  const query = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ items: [{ id: person, version: 3, values: { displayTitle: 'Anna' } }] }))
  vi.stubGlobal('fetch', query)
  render(<QueryClientProvider client={new QueryClient()}><FieldSet locale="en">
    <RecordInput {...props} field={owner} name="owner" mode="transition" onChange={change} onOpen={open} />
  </FieldSet></QueryClientProvider>)
  const input = screen.getByRole('combobox')
  expect(input.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  await userEvent.click(input)
  await userEvent.click(await screen.findByRole('option', { name: 'Anna' }))
  const [url, init] = query.mock.calls[0]
  expect(url).toBe('/api/web/records/Person/query')
  expect(JSON.parse(String(init.body))).toEqual({ source: { object: 'Order', id }, candidateField: 'owner', limit: 100 })
  expect(change).toHaveBeenLastCalledWith({ ownerId: person })
  const link = screen.getByRole('link', { name: 'Anna' })
  expect(link).toHaveAttribute('href', '/crm/Person/record/' + person)
  await userEvent.click(link)
  expect(open).toHaveBeenCalledWith('Person', person)
})

it('keeps reference titles readable without inventing a missing target route or membership', () => {
  const shared = { ...row, values: { ownerId: person, ownerName: 'Anna' } }
  const view = (field: FieldInfo, canOpen: boolean) => <QueryClientProvider client={new QueryClient()}>
    <RecordInput {...props} name="owner" field={{ ...field, update: false }} mode="saved"
      row={{ ...shared, relationAccess: { owner: { canOpen } } }} />
  </QueryClientProvider>
  const { rerender } = render(view(owner, false))
  expect(screen.queryByRole('link')).toBeNull()
  rerender(view({ ...owner, targets: [] }, true))
  expect(screen.getByText('Anna')).toBeVisible()
  expect(screen.queryByRole('link')).toBeNull()
  rerender(view(owner, true))
  expect(screen.getByRole('link', { name: 'Anna' })).toHaveAttribute('href', '/crm/Person/record/' + person)
})

it.each(['admin', 'transition'] as const)('uses the administrative CRM field and reports exact changes in %s', mode => {
  const change = vi.fn()
  const invalid = vi.fn()
  render(<RecordInput {...props} mode={mode} onChange={change} onInvalid={invalid} />)
  const input = screen.getByRole('textbox', { name: 'Price' })
  expect(input.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'admin')
  edit('12,')
  expect(invalid).toHaveBeenLastCalledWith('price', expect.any(String))
  expect(input).toHaveValue('12,')
  edit('12,30')
  expect(invalid).toHaveBeenLastCalledWith('price', undefined)
  expect(change).toHaveBeenLastCalledWith({ amount: '12.30', unit: 'EUR' })
  edit('')
  expect(change).toHaveBeenLastCalledWith({ amount: null, unit: null })
})

it('restores a canceled draft and replaces clean inputs when the server recalculates the row', () => {
  const change = vi.fn()
  const form = (values: RecordValues) => <RecordInput {...props} row={{ ...row, values }} mode="create" onChange={change} />
  const { rerender } = render(form(row.values))
  const input = screen.getByRole('textbox')
  expect(input.closest('[data-field-usage]')).toHaveAttribute('data-field-usage', 'card')
  edit('15')
  rerender(form({ ...row.values, amount: '15' }))
  fireEvent.keyDown(input, { key: 'Escape' })
  expect(change).toHaveBeenLastCalledWith(row.values)
  expect(input).toHaveValue('11.00')
  rerender(form({ amount: '100.00', unit: 'RUB' }))
  expect(input).toHaveValue('100.00')
})

it('checks scale before writing both published attributes and clears issues after correction', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ id, version: 5, values: { amount: '10.20', unit: 'EUR' } }))
  vi.stubGlobal('fetch', fetch)
  render(<RecordFields object="Order" csrfToken="test" snapshot={row} error="error" conflict="conflict">
    <RecordInput {...props} mode="saved" />
  </RecordFields>)
  edit('10,200')
  commit()
  expect(screen.getByRole('alert')).toHaveTextContent('2')
  expect(fetch).not.toHaveBeenCalled()
  edit('10,20')
  commit()
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ version: 4, values: { amount: '10.20', unit: 'EUR' } })
  expect(screen.queryByRole('alert')).toBeNull()
})

it('shows every addressed rejection on the triggering input without exposing unrelated diagnostics', async () => {
  const cause = { object: 'Order', id, field: 'price', action: 'update' }
  const problem = { object: 'Order', id, field: 'total', code: 'invalid_when', severity: 'error' }
  const fetch = vi.fn(async () => Response.json({ error: 'validation_failed', action: 'update', issues: [
    { ...problem, field: 'price', severity: 'warning', params: { message: 'Advisory only' } },
    { ...problem, field: 'hidden', causedBy: [{ ...cause, id: person }], params: { message: 'Wrong record' } },
    { ...problem, object: 'Person', field: 'price', params: { message: 'Wrong object' } },
    { ...problem, causedBy: [cause], params: { message: 'Payment required.' } },
    { ...problem, field: 'folder', code: 'required', causedBy: [cause] },
    { code: 'invalid_when', attribute: 'amount', params: { message: 'Limit exceeded.' } },
    { ...problem, field: 'price', params: { message: 'Review price.' } },
  ] }, { status: 400 }))
  vi.stubGlobal('fetch', fetch)
  const view = (locale: 'ru' | 'en', caption = 'Order total') => <FieldSet locale={locale}>
    <RecordFields object="Order" csrfToken="test" snapshot={row} error="error" conflict="conflict"
      fieldLabel={name => name === 'total' ? caption : undefined}>
      <RecordInput {...props} mode="saved" />
    </RecordFields>
  </FieldSet>
  const { rerender } = render(view('en'))
  edit('12')
  commit()
  const error = await screen.findByRole('alert')
  expect(error).toHaveTextContent('Order total · Payment required.')
  expect(error).toHaveTextContent('Fill in this field.')
  expect(error).toHaveTextContent('Limit exceeded. Review price.')
  expect(error).not.toHaveTextContent(/Wrong|Advisory|folder|hidden|439d64f1/)
  rerender(view('en', '{reason}'))
  expect(error).toHaveTextContent('{reason} · Payment required.')
  rerender(view('en', ''))
  expect(error).toHaveTextContent('Related field · Payment required.')
  expect(error).not.toHaveTextContent(/Order total|reason/)
  rerender(view('ru'))
  expect(error).toHaveTextContent('Заполните это поле.')
  expect(fetch).toHaveBeenCalledOnce()
  edit('13')
  expect(screen.queryByRole('alert')).toBeNull()
})

it('guards the card from blur through the last queued save and notifies the owner of the failure', async () => {
  let first!: (response: Response) => void
  let second!: (response: Response) => void
  const fetch = vi.fn().mockReturnValueOnce(new Promise(resolve => { first = resolve }))
    .mockReturnValueOnce(new Promise(resolve => { second = resolve }))
  vi.stubGlobal('fetch', fetch)
  const pending = vi.fn()
  const failed = vi.fn()
  render(<RecordFields object="Order" csrfToken="test" snapshot={row} error="error" conflict="conflict"
    onPendingChange={pending} onFailure={failed}>
    <RecordInput {...props} mode="saved" />
  </RecordFields>)
  const input = screen.getByRole('textbox')
  fireEvent.focus(input)
  fireEvent.blur(input)
  expect(pending).not.toHaveBeenCalled()
  edit('12')
  fireEvent.blur(input)
  expect(pending.mock.calls).toEqual([['field']])
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce())
  edit('13')
  commit()
  first(Response.json({ id, version: 5, values: { amount: '12', unit: 'EUR' } }))
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
  expect(pending.mock.calls).toEqual([['field']])
  second(Response.json({ error: 'conflict' }, { status: 409 }))
  await waitFor(() => expect(pending.mock.calls).toEqual([['field'], [false]]))
  expect(failed).toHaveBeenCalledWith(expect.objectContaining({ status: 409 }))
  expect(input).toHaveValue('13')
})

it.each(['granted', 'denied', 'changed', 'switched'])('holds the next field for the grant check and handles %s', async outcome => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) =>
    Response.json({ id, version: 6, values: { amount: '12', unit: 'EUR' } }))
  vi.stubGlobal('fetch', fetch)
  const failed = vi.fn()
  const pending = vi.fn()
  const view = (access: 'checking' | 'granted' | 'denied', snapshot = row) =>
    <RecordFields object="Order" csrfToken="test" snapshot={snapshot} error="error" conflict="conflict"
      access={access} onPendingChange={pending} onFailure={failed}>
      <RecordInput {...props} row={snapshot} mode="saved" />
    </RecordFields>
  const { rerender } = render(view('granted'))
  edit('12')
  rerender(view('checking', { ...row, version: 5 }))
  commit()
  expect(pending).toHaveBeenLastCalledWith('field')
  expect(failed).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
  expect(screen.getByRole('textbox')).toHaveValue('12')
  const next = { ...row, id: outcome === 'switched' ? person : row.id, version: 5,
    values: { ...row.values, amount: outcome === 'changed' ? '13.00' : row.values.amount } }
  rerender(view(outcome === 'denied' ? 'denied' : 'granted', next))
  if (outcome === 'changed') {
    const dialog = await screen.findByRole('dialog')
    expect(dialog).toHaveTextContent('13.00')
    expect(dialog).toHaveTextContent('EUR')
    await userEvent.click(screen.getByRole('button', { name: 'Оставить текущее' }))
  }
  await waitFor(() => expect(pending).toHaveBeenLastCalledWith(false))
  if (outcome === 'granted') {
    expect(fetch).toHaveBeenCalledOnce()
    expect(JSON.parse(String(fetch.mock.calls[0][1].body))).toEqual({ version: 5, values: { amount: '12', unit: 'EUR' } })
    expect(failed).not.toHaveBeenCalled()
  } else {
    expect(fetch).not.toHaveBeenCalled()
    expect(screen.getByRole('textbox')).not.toHaveAttribute('aria-invalid', 'true')
    if (outcome === 'switched') expect(screen.getByRole('textbox')).not.toHaveValue('12')
    else if (outcome === 'denied') expect(failed).toHaveBeenCalledWith(expect.objectContaining({ status: 403 }))
    else {
      expect(screen.getByRole('textbox')).toHaveValue('13.00')
      expect(failed).not.toHaveBeenCalled()
    }
  }
})

it('keeps withheld roles out of writes and applies visibility hints to the complete field', () => {
  const { rerender } = render(<RecordInput {...props} mode="saved" row={{ ...row, values: { amount: '25.00' } }} />)
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.getByText('25.00')).toBeVisible()
  rerender(<RecordInput {...props} mode="saved" row={{ ...row, ruleStates: { price: { visible: false } } }} />)
  expect(screen.queryByText('Price')).toBeNull()
})

it('accepts safe integer input as a number, including zero, without truncating overflow', () => {
  const change = vi.fn()
  const invalid = vi.fn()
  const integer = { ...field, type: 'integer', attributes: [field.attributes[0]] }
  render(<RecordInput {...props} field={integer} mode="transition" onChange={change} onInvalid={invalid} />)
  edit('0')
  expect(change).toHaveBeenLastCalledWith({ amount: 0 })
  edit('9007199254740992')
  expect(invalid).toHaveBeenLastCalledWith('price', expect.any(String))
  expect(screen.getByRole('textbox')).toHaveValue('9007199254740992')
})

it('prefers an available field currency over the shared default only when a new amount is entered', async () => {
  const change = vi.fn()
  const view = (availableCurrencies: string[]) => <PreferencesContext value={{
    ...resolvePreferences(), availableCurrencies, defaultCurrency: 'USD',
  }}>
    <RecordInput {...props} field={{ ...field, settings: { ...field.settings, defaultCurrency: 'EUR' } }}
      row={{ ...row, values: {} }} mode="create" onChange={change} />
  </PreferencesContext>
  const { rerender } = render(view([]))
  const unit = screen.getByRole('combobox')
  expect(unit).toHaveTextContent('€')
  rerender(view(['KZT', 'USD']))
  expect(unit).toHaveTextContent('$')
  expect(change).not.toHaveBeenCalled()
  edit('32.01')
  expect(change).toHaveBeenLastCalledWith({ amount: '32.01', unit: 'USD' })
  await userEvent.click(unit)
  expect(screen.getAllByRole('option')).toHaveLength(2)
  await userEvent.click(screen.getByRole('option', { name: /KZT/ }))
  expect(change).toHaveBeenLastCalledWith({ amount: '32.01', unit: 'KZT' })
})

it('retains a fixed currency outside the selection without offering an invalid replacement', () => {
  const change = vi.fn()
  render(<PreferencesContext value={{ ...resolvePreferences(), availableCurrencies: ['USD'], defaultCurrency: 'USD' }}>
    <RecordInput {...props} field={{ ...field, settings: { ...field.settings, currency: 'EUR' } }}
      row={{ ...row, values: {} }} mode="create" onChange={change} />
  </PreferencesContext>)
  expect(screen.getByRole('combobox')).toBeDisabled()
  expect(screen.getByRole('combobox')).toHaveTextContent('€')
  edit('8.95')
  expect(change).toHaveBeenLastCalledWith({ amount: '8.95', unit: 'EUR' })
})

it('does not edit a hidden currency unit or an administrator-defined additional role', () => {
  const single = { ...field, attributes: field.attributes.slice(0, 1) }
  const { rerender } = render(<RecordInput {...props} field={single} mode="saved" />)
  expect(screen.queryByRole('textbox')).toBeNull()
  const extended = { ...field, attributes: [...field.attributes, { ...field.attributes[1], key: 'tax', role: 'tax' }] }
  rerender(<RecordInput {...props} field={extended} mode="create" />)
  expect(screen.queryByRole('textbox')).toBeNull()
})

it('uses the rule state for editability and option selection', () => {
  const stage = { ...field, type: 'enum', attributes: [field.attributes[0]],
    settings: { options: [{ key: 'approved', label: 'Approved' }, { key: 'start', label: 'Start' }] } }
  const record = { ...row, values: { amount: 'start' }, ruleStates: { price: { optionKeys: ['start'] } } }
  const { rerender } = render(<RecordInput {...props} field={stage} row={record} mode="transition" />)
  expect(screen.getByRole('combobox')).toHaveTextContent('Start')
  rerender(<RecordInput {...props} field={stage} row={{ ...record, ruleStates: { price: { editable: false } } }} mode="saved" />)
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(screen.getByText('Start')).toBeVisible()
})

it('respects per-field boolean presentation and preserves a false selection in administration', async () => {
  const change = vi.fn()
  const flag: FieldInfo = { ...field, type: 'boolean', settings: { displayMode: 'select', label: 'Enabled' },
    attributes: [{ key: 'active', kind: 'boolean', role: 'value', sortable: true }] }
  render(<FieldSet locale="en"><RecordInput {...props} name="active" field={flag} mode="admin" onChange={change} /></FieldSet>)
  await userEvent.click(screen.getByRole('combobox', { name: 'Enabled' }))
  await userEvent.click(screen.getByRole('option', { name: 'No' }))
  expect(change).toHaveBeenLastCalledWith({ active: false })
})

it('keeps both, presence and work-in-progress modes distinct in a resource category draft', async () => {
  const change = vi.fn()
  const mode = translateSchema({ revision: 'r', maxHops: 2, object: 'ResourceSection', fields: {
    requiresPresence: { ...field, type: 'boolean', settings: { displayMode: 'select', nullable: true },
      attributes: [{ key: 'requiresPresence', kind: 'boolean', role: 'value', sortable: true }] },
  } }, 'en').fields.requiresPresence
  render(<FieldSet locale="en"><RecordInput {...props} name="requiresPresence" field={mode} mode="create"
    row={{ object: 'ResourceSection', id, values: { requiresPresence: null } }} onChange={change} /></FieldSet>)
  const select = screen.getByRole('combobox', { name: 'Work mode' })
  expect(select).toHaveTextContent('Both modes')
  for (const [name, value] of [['Presence required', true], ['Long-running work without booking (WIP)', false], ['Both modes', null]] as const) {
    await userEvent.click(select)
    await userEvent.click(screen.getByRole('option', { name }))
    expect(change).toHaveBeenLastCalledWith({ requiresPresence: value })
  }
})

it('keeps a non-inline field readable and honors its copy preference', () => {
  const time: FieldInfo = { ...field, type: 'date', settings: { label: 'Start', displayFormat: 'yyyy/MM/dd',
    presentation: { inlineEditable: false, copyable: false } },
    attributes: [{ key: 'start', kind: 'date', role: 'value', sortable: true }] }
  render(<FieldSet locale="en" copy={{ copy: 'Copy', copied: 'Done', failed: 'Failed' }}>
    <RecordInput {...props} row={{ ...row, values: { start: '2026-03-19' } }} name="start" field={time} mode="saved" />
  </FieldSet>)
  expect(screen.getByText('2026/03/19')).toBeVisible()
  expect(screen.queryByRole('textbox')).toBeNull()
  expect(screen.queryByRole('button', { name: 'Copy' })).toBeNull()
})

it('keeps option publication out of previews, restricted fields and protected catalogs', () => {
  const source = { kind: 'catalog', catalogId: id }
  const style: FieldInfo = { ...office, type: 'enum', attributes: [office.attributes[1]],
    settings: { label: 'Style', options: ['plain'], optionSource: source, allowCustomOptions: true } }
  const record = { ...row, values: { officeValue: 'plain' } }
  const input = { ...props, field: style, row: record }
  const { rerender } = render(<RecordInput {...input} mode="admin" row={{ ...record, id: '' }} />)
  const select = () => expect(screen.getByRole('combobox', { name: 'Style' }).tagName).toBe('BUTTON')
  select()
  rerender(<RecordInput {...input} mode="admin" />)
  select()
  rerender(<RecordInput {...input} mode="create" />)
  select()
  rerender(<RecordInput {...input} mode="saved" row={{ ...record, ruleStates: { price: { optionKeys: ['plain'] } } }} />)
  select()
  rerender(<RecordInput {...input} mode="saved"
    field={{ ...style, settings: { label: 'Style', options: ['plain'], optionSource: source } }} />)
  select()
})

it('creates custom choices on drafts and keeps a saved multi-selection through a live resync', async () => {
  const user = userEvent.setup()
  const client = new QueryClient()
  const catalogId = '09781dce-9372-4ecd-83ab-b65ffa0e3c9f'
  const options = ['plain', { key: 'design', label: 'Design', active: true }, { key: 'old', label: 'Retired', active: false }]
  const single: FieldInfo = { type: 'enum', multiple: false, create: true, update: true,
    attributes: [{ key: 'style', role: 'value', kind: 'text', sortable: true }],
    settings: { label: 'Style', allowCustomOptions: true, optionSource: { kind: 'catalog', catalogId }, options } }
  const multi: FieldInfo = { ...single, type: 'multi_enum', multiple: true }
  client.setQueryData(['crm', 'schema', undefined, 'Order'], { object: 'Order', revision: 'r1', fields: { style: single, other: multi } })
  const posts: object[] = []
  const patches: object[] = []
  let release!: () => void
  const published = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body))
    if (url === '/api/web/options' && init.method === 'POST') {
      posts.push(body)
      if (body.label === 'Unavailable') return Response.json({}, { status: 403 })
      if (!body.draftRevision) await published
      const key = body.draftRevision ? 'print' : 'cut'
      return Response.json({ key, catalogId, revision: 'r' + posts.length,
        options: [...options, { key, label: key, labels: { en: body.label }, active: true }] })
    }
    expect(url).toBe('/api/web/records/Order/' + id)
    expect(init.method).toBe('PATCH')
    patches.push(body)
    return Response.json({ id, version: 6, values: body.values })
  })
  const change = vi.fn()
  const draft = { ...row, values: { style: 'plain' } }
  const input = { ...props, field: single, name: 'style', row: draft }
  const { rerender } = render(<QueryClientProvider client={client}><FieldSet locale="en">
    <RecordInput {...input} mode="create" revision={3} onChange={change} />
  </FieldSet></QueryClientProvider>)
  const type = async (label: string) => {
    const input = screen.getByRole('combobox', { name: 'Style' })
    await user.click(input)
    await user.clear(input)
    await user.keyboard(label + '{Enter}')
  }
  await type('Retired')
  expect(change).not.toHaveBeenCalled()
  await type('dESIGN')
  expect(change).toHaveBeenLastCalledWith({ style: 'design' })
  expect(posts).toHaveLength(0)
  await type('Unavailable')
  expect(await screen.findByText(/Could not add the option/)).toBeVisible()
  expect(change).toHaveBeenCalledOnce()
  await type('  Print  ')
  await waitFor(() => expect(change).toHaveBeenLastCalledWith({ style: 'print' }))
  expect(posts[1]).toEqual({ object: 'Order', id, draftRevision: 3, field: 'style', label: 'Print', locale: 'en' })
  expect(screen.getByRole('combobox', { name: 'Style' })).toHaveValue('Print')
  expect(client.getQueryData(['crm', 'schema', undefined, 'Order'])).toMatchObject({
    revision: 'r2', fields: { other: { settings: { options: expect.arrayContaining([expect.objectContaining({ key: 'print' })]) } } },
  })
  expect(patches).toHaveLength(0)
  const snapshot = { ...row, values: { style: ['design', 'legacy'] } }
  const saved = (paused: boolean, version = 4) => <QueryClientProvider client={client}><FieldSet locale="en">
    <RecordFields object="Order" csrfToken="test" snapshot={{ ...snapshot, version }} paused={paused} error="error" conflict="conflict">
      {!paused && <RecordInput {...input} field={multi} mode="saved" row={snapshot} />}
    </RecordFields>
  </FieldSet></QueryClientProvider>
  rerender(saved(false))
  await type('Cut')
  expect(posts[2]).toEqual({ object: 'Order', id, field: 'style', label: 'Cut', locale: 'en' })
  rerender(saved(true))
  release()
  await waitFor(() => expect(client.isMutating()).toBe(0))
  expect(patches).toHaveLength(0)
  rerender(saved(false, 5))
  await waitFor(() => expect(patches).toEqual([{ version: 5, values: { style: ['design', 'legacy', 'cut'] } }]))
})

it('marks a rejected title or tag on its own field, permits another edit, and reports write conflicts', async () => {
  const user = userEvent.setup()
  const title = { ...office, type: 'short_text', attributes: [{ key: 'name', role: 'value', kind: 'text', sortable: true }] }
  const tags = { ...title, type: 'multi_enum', multiple: true,
    attributes: [{ key: 'tags', role: 'value', kind: 'text', sortable: false }] }
  const snapshot = { ...row, values: { ...row.values, name: 'Before', tags: ['red'] } }
  const changes = vi.fn()
  const failed = vi.fn()
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.endsWith('/tags')) return Response.json({ version: 1, items: [
      { key: 'red', label: 'Red', color: '#64748b', active: true },
    ] })
    const body = JSON.parse(String(init.body))
    changes(body)
    if ('amount' in body.values) return Response.json({ ...snapshot, version: 5, values: { ...snapshot.values, ...body.values } })
    if (body.version === 5) return Response.json({ error: 'conflict' }, { status: 409 })
    const field = Object.keys(body.values)[0]
    return Response.json({ error: 'validation_failed', issues: [
      { field, code: 'invalid_when', params: { message: 'Rejected ' + field } },
    ] }, { status: 400 })
  })
  render(<QueryClientProvider client={new QueryClient()}><FieldSet locale="en">
    <RecordFields object="Order" csrfToken="test" snapshot={snapshot} error="error" conflict="conflict" onFailure={failed}>
      <RecordInput {...props} mode="saved" row={snapshot} field={title} name="name" cardTitle />
      <RecordInput {...props} mode="saved" row={snapshot} field={tags} name="tags" cardTags hideLabel />
      <RecordInput {...props} mode="saved" row={snapshot} />
    </RecordFields>
  </FieldSet></QueryClientProvider>)
  const name = screen.getByDisplayValue('Before')
  const save = (target: HTMLElement, value: string) => {
    fireEvent.change(target, { target: { value } })
    fireEvent.keyDown(target, { key: 'Enter' })
  }
  save(name, 'After')
  const titleError = await screen.findByRole('button', { name: 'Rejected name' })
  expect(titleError.closest('[data-field-type]')).toBe(name.closest('[data-field-type]'))
  await user.click(await screen.findByRole('button', { name: 'Remove tag Red' }))
  const tagError = await screen.findByRole('button', { name: 'Rejected tags' })
  expect(tagError.closest('[data-field-type]')).toHaveAttribute('data-field-type', 'multi_enum')
  expect(titleError).toBeVisible()
  save(screen.getByRole('textbox', { name: 'Price' }), '12')
  await waitFor(() => expect(changes).toHaveBeenCalledTimes(3))
  save(name, 'Revised')
  await waitFor(() => expect(failed).toHaveBeenLastCalledWith(expect.objectContaining({ status: 409 })))
  expect(changes).toHaveBeenLastCalledWith({ version: 5, values: { name: 'Revised' } })
  expect(await screen.findByRole('button', { name: 'conflict' })).toBeVisible()
  expect(name).toHaveValue('Revised')
  expect(name).not.toHaveAttribute('aria-invalid', 'true')
  expect(tagError).toBeVisible()
})

it('saves tag keys on a draft and an existing record, creating only new labels on Enter', async () => {
  const user = userEvent.setup()
  const field: FieldInfo = { type: 'multi_enum', multiple: true, create: true, update: true,
    attributes: [{ key: 'tags', role: 'value', kind: 'text', sortable: false }] }
  const option = (key: string, label: string, active = true) => ({ key, label, active, color: '#64748b' })
  const items = [{ ...option('design', 'Design'), labels: { ru: 'Дизайн' } }, option('old', 'Retired', false)]
  let release!: () => void
  const publishing = new Promise<void>(resolve => { release = resolve })
  let acceptFirst!: () => void
  const firstSelection = new Promise<void>(resolve => { acceptFirst = resolve })
  const posts: object[] = []
  const patches: object[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === '/api/web/tags' && init.method === 'GET') return Response.json({ version: items.length, items })
    const body = JSON.parse(String(init.body))
    if (url === '/api/web/tags' && init.method === 'POST') {
      posts.push(body)
      const key = posts.length === 1 ? 'pechat' : 'ofis'
      if (key === 'ofis') await publishing
      items.push(option(key, body.label))
      return Response.json({ key, version: items.length, items })
    }
    expect(url).toBe('/api/web/records/Order/' + id)
    expect(init.method).toBe('PATCH')
    patches.push(body)
    if (patches.length === 3) await firstSelection
    return Response.json({ id, version: row.version + patches.length, values: body.values })
  })
  const client = new QueryClient()
  const change = vi.fn()
  const input = { ...props, field, name: 'tags', hideLabel: true, cardTags: true }
  const { rerender } = render(<QueryClientProvider client={client}><FieldSet locale="en">
    <RecordInput {...input} mode="create" row={{ object: 'Order', id, values: {} }} revision={3} onChange={change} />
  </FieldSet></QueryClientProvider>)
  const open = async () => user.click(await screen.findByRole('button', { name: 'Add tag' }))
  await open()
  await user.keyboard('Retired{Enter}')
  expect(screen.getByText('This tag is unavailable')).toBeVisible()
  expect(change).not.toHaveBeenCalled()
  await user.clear(screen.getByRole('combobox'))
  await user.keyboard('  дИЗАЙН  {Enter}')
  expect(change).toHaveBeenLastCalledWith({ tags: ['design'] })
  await user.keyboard('dESIGN{Enter}')
  expect(change).toHaveBeenCalledTimes(1)
  expect(posts).toHaveLength(0)
  expect(screen.getByRole('combobox')).toHaveFocus()
  await user.clear(screen.getByRole('combobox'))
  await user.keyboard('  Печать  {Enter}')
  await waitFor(() => expect(change).toHaveBeenLastCalledWith({ tags: ['design', 'pechat'] }))
  expect(posts).toEqual([{ object: 'Order', id, draftRevision: 3, label: 'Печать', locale: 'en' }])
  expect(screen.getByText('Печать')).toBeVisible()
  expect(patches).toHaveLength(0)

  const snapshot = { ...row, values: { tags: ['old', 'pechat'] } }
  rerender(<QueryClientProvider client={client}><FieldSet locale="en">
    <RecordFields object="Order" csrfToken="test" snapshot={snapshot} error="error" conflict="conflict">
      <RecordInput {...input} mode="saved" row={snapshot} />
    </RecordFields>
  </FieldSet></QueryClientProvider>)
  await open()
  await user.keyboard('Офис{Enter}')
  await waitFor(() => expect(posts).toHaveLength(2))
  expect(screen.getByRole('button', { name: 'Add tag' })).toBeVisible()
  expect(screen.queryByText('Loading')).toBeNull()
  release()
  await waitFor(() => expect(patches).toEqual([{ version: 4, values: { tags: ['old', 'pechat', 'ofis'] } }]))
  expect(posts[1]).toEqual({ object: 'Order', id, label: 'Офис', locale: 'en' })
  expect(screen.getByText('Офис').closest<HTMLElement>('.tag-frame')?.style.getPropertyValue('--color-control-accent')).toBe('#64748b')
  await user.click(screen.getByRole('button', { name: 'Remove tag Печать' }))
  await waitFor(() => expect(patches[1]).toEqual({ version: 5, values: { tags: ['old', 'ofis'] } }))
  expect(screen.getByText('Retired')).toBeVisible()

  await open()
  await user.click(await screen.findByRole('option', { name: 'Design' }))
  await waitFor(() => expect(patches[2]).toEqual({ version: 6, values: { tags: ['old', 'ofis', 'design'] } }))
  expect(screen.queryByRole('option', { name: 'Design' })).toBeNull()
  await user.click(screen.getByRole('option', { name: 'Печать' }))
  expect(screen.getByRole('button', { name: 'Remove tag Печать' })).toBeVisible()
  await user.keyboard('{Escape}')
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(patches).toHaveLength(3)
  acceptFirst()
  await waitFor(() => expect(patches[3]).toEqual({ version: 7, values: { tags: ['old', 'ofis', 'design', 'pechat'] } }))
  expect(posts).toHaveLength(2)
})

it('restores legacy multiline field help after higher-priority feedback and respects an explicit opt-out', () => {
  const text = 'First line\n{literal}'
  const input = (descriptionEnabled?: boolean, issue?: string, warning?: string, description = text) =>
    <FieldSet locale="en"><RecordInput {...props} mode="create" field={{...field, settings: { ...field.settings, description, ...descriptionEnabled !== undefined && { descriptionEnabled } }}}
      issue={issue} warning={warning} /></FieldSet>
  const { container, rerender } = render(input())
  const help = () => container.querySelectorAll('[data-field-help]')
  expect(help()).toHaveLength(1)
  expect(help()[0].getAttribute('aria-label')).toBe(text)
  expect(help()[0].getAttribute('tabindex')).toBe('-1')
  rerender(input(true, 'Invalid', 'Warning'))
  expect(help()).toHaveLength(1)
  expect(help()[0].getAttribute('aria-label')).toBe('Invalid')
  rerender(input(true, undefined, 'Warning'))
  expect(help()[0].getAttribute('aria-label')).toBe('Warning')
  rerender(input(true))
  expect(help()[0].getAttribute('aria-label')).toBe(text)
  rerender(input(false))
  expect(help()).toHaveLength(0)
  rerender(input(true, undefined, undefined, ' \n '))
  expect(help()).toHaveLength(0)
})
