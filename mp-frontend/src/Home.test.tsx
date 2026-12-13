import { I18nProvider } from '@lingui/react'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ComponentProps } from 'react'
import { expect, it, vi } from 'vitest'
import { Home } from './Home'
import { createI18n } from './i18n'

function showHome(overrides: Partial<ComponentProps<typeof Home>> = {}, language = 'en') {
  const props = {
    dark: false, profileFailed: false, signingOut: false, signOutFailed: false,
    signOut: vi.fn(), retryProfile: vi.fn(), ...overrides,
  }
  render(<I18nProvider i18n={createI18n([language])}><Home {...props} /></I18nProvider>)
  return props
}

it.each([
  ['en-GB', 'Full Name', 'Login', 'Sign out'],
  ['ru-RU', 'Полное имя', 'Логин', 'Выйти'],
  ['fr-FR', 'Full Name', 'Login', 'Sign out'],
])('shows the signed-in profile in the supported language for %s', async (language, name, login, action) => {
  const user = userEvent.setup()
  const profile = { name: 'Alex Doe', login: 'alex@example.org' }
  const { signOut } = showHome({ profile }, language)
  expect(screen.getByRole('main')).toContainElement(screen.getByRole('heading', { level: 1, name: 'MP CRM' }))
  expect(screen.getByText(name).closest('dl')).toContainElement(screen.getByText(profile.name))
  expect(screen.getByText(login).closest('dl')).toContainElement(screen.getByText(profile.login))
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  await user.click(screen.getByRole('button', { name: action }))
  expect(signOut).toHaveBeenCalledOnce()
})

it('shows only the login when it also serves as the display name', () => {
  showHome({ profile: { name: 'member01', login: 'member01' } })
  expect(screen.getByText('Login').closest('dl')).toContainElement(screen.getByText('member01'))
  expect(screen.queryByText('Full Name')).not.toBeInTheDocument()
})

it('allows signing out while the profile is loading', async () => {
  const user = userEvent.setup()
  const { signOut } = showHome()
  expect(screen.getByRole('status')).toHaveTextContent('Loading profile…')
  await user.click(screen.getByRole('button', { name: 'Sign out' }))
  expect(signOut).toHaveBeenCalledOnce()
})

it('offers independent retry and sign-out actions when the profile cannot be loaded', async () => {
  const user = userEvent.setup()
  const { retryProfile, signOut } = showHome({ profileFailed: true })
  expect(screen.getByRole('alert')).toHaveTextContent('Could not load profile')
  await user.click(screen.getByRole('button', { name: 'Retry' }))
  expect(retryProfile).toHaveBeenCalledOnce()
  expect(signOut).not.toHaveBeenCalled()
  await user.click(screen.getByRole('button', { name: 'Sign out' }))
  expect(signOut).toHaveBeenCalledOnce()
})

it('prevents a second sign-out request while the first one is pending', () => {
  showHome({ signingOut: true })
  const button = screen.getByRole('button', { name: 'Sign out' })
  expect(button).toBeDisabled()
  expect(button).toHaveAttribute('aria-busy', 'true')
})

it('keeps the profile and allows another attempt when sign-out fails', async () => {
  const user = userEvent.setup()
  const { signOut } = showHome({ signOutFailed: true, profile: { name: 'Alex Doe', login: 'member01' } })
  expect(screen.getByRole('alert')).toHaveTextContent('Could not sign out. Try again.')
  expect(screen.getByText('member01')).toBeVisible()
  await user.click(screen.getByRole('button', { name: 'Sign out' }))
  expect(signOut).toHaveBeenCalledOnce()
})
