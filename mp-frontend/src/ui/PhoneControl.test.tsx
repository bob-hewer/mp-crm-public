import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { PhoneControl } from './PhoneControl'
import { CrmField } from './CrmField'
import { defaultAppearance } from './control-appearance'
import { RecordFields, useFieldDraft } from './field-edit'
import { checkInput } from './feedback/validation'

it('formats a phone during input while sending only international digits to the field', async () => {
  const change = vi.fn()
  const user = userEvent.setup()
  function Editor() {
    const [value, setValue] = useState('')
    return <PhoneControl label="Mobile" appearance={defaultAppearance} locale="en" countryLabel="Country"
      value={value} onValueChange={next => { setValue(next); change(next) }} />
  }
  render(<Editor />)
  const input = screen.getByRole('textbox', { name: 'Mobile' })
  const country = screen.getByRole('combobox', { name: 'Country' })
  expect(input).not.toHaveAttribute('placeholder')
  expect(input).toHaveValue('')
  await user.type(input, '+33123456789')
  expect(input).toHaveValue('1 23 45 67 89')
  expect(change).toHaveBeenLastCalledWith('+33123456789')
  expect(country).toHaveTextContent('+33')
  expect(country).not.toHaveAttribute('title')
  expect(country).toHaveAttribute('aria-description', 'France +33')
  await user.hover(country)
  expect(screen.queryByRole('tooltip')).toBeNull()
  expect(await screen.findByRole('tooltip', {}, { timeout: 2200 })).toHaveTextContent('France +33')
  await user.unhover(country)
  await user.clear(input)
  expect(change).toHaveBeenLastCalledWith('')
})

it('blocks PATCH for an impossible number and submits the corrected digits even with a range advisory', async () => {
  const user = userEvent.setup()
  const id = '439d64f1-2432-4453-a3ba-911d5c9ca0cc'
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ id, version: 2, values: {} }))
  const encode = vi.fn((phone: string) => ({ phone }))
  function Editor() {
    const [value, onValueChange] = useFieldDraft<string>('+12025550129', encode, undefined, text => {
      const result = checkInput({ type: 'phone' }, text)
      if (result.status !== 'ok') return { issue: result.status }
      return { value: text, warning: result.warning?.code }
    })
    return <PhoneControl label="Mobile" appearance={defaultAppearance} locale="en" countryLabel="Country"
      value={value} onValueChange={onValueChange} />
  }

  try {
    render(<RecordFields object="Contact" id={id} version={1} csrfToken="fixture" error="Error" conflict="Conflict">
      <CrmField fieldType="phone" label="Mobile" dark={false}>{() => <Editor />}</CrmField>
    </RecordFields>)
    const input = screen.getByRole('textbox')
    await user.clear(input)
    await user.type(input, '+7999{Enter}')
    expect(screen.getByRole('alert')).toHaveTextContent('invalid')
    expect(input).toHaveValue('+7999')
    expect(encode).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()

    await user.clear(input)
    await user.type(input, '+12005550123')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(fetch).not.toHaveBeenCalled()
    await user.keyboard('{Enter}')
    expect(fetch).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledWith('/api/web/records/Contact/' + id, expect.objectContaining({
      method: 'PATCH', body: JSON.stringify({ version: 1, values: { phone: '+12005550123' } }),
    }))
  } finally {
    fetch.mockRestore()
  }
})

it('shows only the full formatted value and no picker when a disabled field receives replacements', () => {
  const change = vi.fn()
  const field = (value: string, locale: 'ru' | 'en') => (
    <CrmField fieldType="phone" label="Mobile" dark={false} disabled>
      {control => <PhoneControl {...control} locale={locale} countryLabel="Country" value={value} onValueChange={change} />}
    </CrmField>
  )
  const { rerender } = render(field('', 'en'))
  const phone = screen.getByRole('textbox')
  expect(phone).toBeDisabled()
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(phone).toHaveValue('')
  rerender(field('+7', 'ru'))
  expect(phone).toHaveValue('')
  rerender(field('+12025550129', 'en'))
  expect(phone).toHaveValue('+1 202 555 0129')
  rerender(field('+79991234567', 'ru'))
  expect(phone).toHaveValue('+7 999 123 45 67')
  expect(screen.queryByRole('combobox')).toBeNull()
  expect(change).not.toHaveBeenCalled()
})
