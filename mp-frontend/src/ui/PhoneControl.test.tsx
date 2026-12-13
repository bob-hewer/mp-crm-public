import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { useState } from 'react'
import { expect, it, vi } from 'vitest'
import { PhoneControl } from './PhoneControl'
import { CrmField } from './CrmField'
import { defaultAppearance } from './control-appearance'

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
  expect(input).toHaveValue('+33 1 23 45 67 89')
  expect(change).toHaveBeenLastCalledWith('+33123456789')
  expect(country).toHaveTextContent('FR')
  expect(country).not.toHaveAttribute('title')
  expect(country).toHaveAttribute('aria-description', 'France +33')
  await user.hover(country)
  expect(await screen.findByRole('tooltip')).toHaveTextContent('France +33')
  await user.unhover(country)
  await user.clear(input)
  expect(change).toHaveBeenLastCalledWith('')
})

it('reads replacement phone values and locale even when the field is disabled', () => {
  const change = vi.fn()
  const field = (value: string, locale: 'ru' | 'en') => (
    <CrmField fieldType="phone" label="Mobile" dark={false} disabled>
      {control => <PhoneControl {...control} locale={locale} countryLabel="Country" value={value} onValueChange={change} />}
    </CrmField>
  )
  const { rerender } = render(field('', 'en'))
  const phone = screen.getByRole('textbox')
  const country = screen.getByRole('combobox')
  expect(phone).toBeDisabled()
  expect(country).toBeDisabled()
  rerender(field('+12025550129', 'en'))
  expect(phone).toHaveValue('+1 202 555 0129')
  expect(country).toHaveTextContent('US')
  rerender(field('+79991234567', 'ru'))
  expect(phone).toHaveValue('+7 999 123 45 67')
  expect(country).toHaveAttribute('aria-description', 'Россия +7')
  expect(change).not.toHaveBeenCalled()
})
