import { expect, it } from 'vitest'
import { createI18n } from './i18n'

it.each([
  ['en-GB', 'Full Name', 'Login', 'Sign out'],
  ['ru-RU', 'Полное имя', 'Логин', 'Выйти'],
  ['fr-FR', 'Full Name', 'Login', 'Sign out'],
])('resolves regional tags and falls back to English for %s', (language, name, login, action) => {
  const i18n = createI18n([language])
  expect(i18n._('auth.name')).toBe(name)
  expect(i18n._('auth.login')).toBe(login)
  expect(i18n._('auth.signOut')).toBe(action)
})
