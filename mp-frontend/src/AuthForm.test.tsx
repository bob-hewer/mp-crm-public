import { I18nProvider } from '@lingui/react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { expect, it, vi } from 'vitest'
import { AuthForm } from './AuthForm'
import { createI18n } from './i18n'

it.each(['setup', 'invitation'] as const)('collects independent name, email and login in the %s preview', async mode => {
  const user = userEvent.setup()
  const submit = vi.fn(async () => {})
  const invited = mode === 'invitation'
  const address = 'member@example.org'
  const form = mode === 'invitation' ? { mode, invitation: { email: address } } : { mode }
  render(<I18nProvider i18n={createI18n(['en'])}>
    <AuthForm {...form} dark={false} submit={submit} />
  </I18nProvider>)

  const name = screen.getByLabelText('Full Name')
  const email = screen.queryByLabelText('Email')
  const login = screen.getByLabelText('Login')
  const password = screen.getByLabelText('Password')
  const create = screen.getByRole('button', { name: 'Register' })
  expect(create).toHaveClass('h-control-md', 'text-base')
  expect(screen.queryAllByRole('alert')).toHaveLength(0)
  await user.click(create)
  expect(name).toHaveFocus()
  expect(name).toBeInvalid()
  expect(login).toBeInvalid()
  expect(password).toBeInvalid()
  expect(submit).not.toHaveBeenCalled()

  await user.type(name, 'Alex Doe')
  if (invited) {
    expect(email).not.toBeInTheDocument()
    const value = screen.getByText(address)
    expect(value.closest('dd')).toBeInTheDocument()
    await user.click(value)
    expect(value).not.toHaveFocus()
    expect(value.closest('dl')?.querySelector('input,button,[tabindex]')).toBeNull()
  } else {
    if (!email) throw new Error('Missing email input')
    await user.type(email, 'member01')
    expect(email).toBeInvalid()
    await user.clear(email)
    await user.type(email, address)
    expect(email).toBeValid()
  }
  await user.type(login, address)
  expect(login).toBeInvalid()
  await user.clear(login)
  await user.type(login, 'member01')
  await user.type(password, 'x'.repeat(14))
  await user.click(create)
  expect(submit).toHaveBeenCalledExactlyOnceWith('member01', 'x'.repeat(14), { profile: { name: 'Alex Doe', email: address } })
})
