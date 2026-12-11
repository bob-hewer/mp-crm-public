import { render, screen } from '@testing-library/react'
import { I18nProvider } from '@lingui/react'
import { expect, it } from 'vitest'
import { Home } from './Home'
import { createI18n } from './i18n'

it.each([
  ['en-GB', 'Development workspace'],
  ['ru-RU', 'Среда разработки'],
  ['fr-FR', 'Development workspace'],
])('renders the workspace in the supported language for %s', (language, label) => {
  render(<I18nProvider i18n={createI18n([language])}><Home /></I18nProvider>)
  expect(screen.getByRole('heading', { name: 'MP CRM' })).toBeVisible()
  expect(screen.getByText(label)).toBeVisible()
})
