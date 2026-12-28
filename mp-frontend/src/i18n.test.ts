import { expect, it } from 'vitest'
import { createI18n, applyTranslations, translatedOverride } from './i18n'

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

it.each([
  ['en', 'Processed rows: 7'],
  ['ru', 'Обработано строк: 7'],
])('supplies production-ready messages for import counts in %s', (locale, expected) => {
  const i18n = createI18n([locale])
  expect(Array.isArray(i18n.messages['exchange.processed'])).toBe(true)
  expect(i18n._('exchange.processed', { count: 7 })).toBe(expected)
  expect(i18n._('workflows.expressionHelp')).toContain('{fetch.amount}')
})

it('applies installation messages outside the editor and restores defaults on sign-out', () => {
  const i18n = createI18n(['en'])
  applyTranslations(i18n, { en: { 'auth.login': 'User', 'exchange.processed': '{@auth.login}: {count}', 'planning.day': 'Today' } })
  expect(i18n._('exchange.processed', { count: 7 })).toBe('User: 7')
  expect(translatedOverride('en', 'planning.day')).toBe('Today')
  expect(translatedOverride('ru', 'planning.day')).toBeUndefined()
  applyTranslations(i18n, undefined)
  expect(i18n._('auth.login')).toBe('Login')
  expect(translatedOverride('en', 'planning.day')).toBeUndefined()
})

it('does not notify the provider again for equivalent theme responses', () => {
  const i18n = createI18n(['en'])
  applyTranslations(i18n, { en: { 'auth.login': 'Account' } })
  let changes = 0
  const stop = i18n.on('change', () => { changes++ })
  applyTranslations(i18n, { en: { 'auth.login': 'Account' } })
  stop()
  applyTranslations(i18n, undefined)
  expect(changes).toBe(0)
})
