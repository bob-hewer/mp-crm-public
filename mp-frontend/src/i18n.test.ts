import { expect, it } from 'vitest'
import { createI18n, applyTranslations, translatedOverride, factoryMessages, componentI18n } from './i18n'
import { validateCatalog } from './message-ref'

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
  applyTranslations(i18n, { en: { 'auth.login': 'User', 'exchange.processed': '{@auth.login}: {count}', 'planning.monday': 'Today' } })
  expect(i18n._('exchange.processed', { count: 7 })).toBe('User: 7')
  expect(translatedOverride('en', 'planning.monday')).toBe('Today')
  expect(translatedOverride('ru', 'planning.monday')).toBeUndefined()
  applyTranslations(i18n, undefined)
  expect(i18n._('auth.login')).toBe('Login')
  expect(translatedOverride('en', 'planning.monday')).toBeUndefined()
})

it('does not notify the provider again for equivalent theme responses', () => {
  const i18n = createI18n(['en'])
  applyTranslations(i18n, { en: { 'auth.login': 'Account' } })
  let changes = 0
  const stop = i18n.on('change', () => { changes++ })
  applyTranslations(new Proxy(i18n, {}), { en: { 'auth.login': 'Account' } })
  stop()
  applyTranslations(i18n, undefined)
  expect(changes).toBe(0)
})

it('renders editor syntax through Lingui with component references, nested messages and exact counts', () => {
  const i18n = createI18n(['ru'])
  const custom = { ru: {
    'exchange.processed': '{@planning.capacity}: {count} {count|строка|строки|строк|строки}',
    'auth.login': '{@planning.capacity}',
    'planning.capacity': 'Места',
  } }
  applyTranslations(i18n, custom)
  expect(i18n._('exchange.processed', { count: '90071992547409921' })).toBe('Места: 90071992547409921 строка')
  expect(i18n.t('exchange.processed', { count: '1.00' })).toBe('Места: 1.00 строки')
  expect(translatedOverride('ru', 'auth.login')).toBe('Места')
  applyTranslations(i18n, { ru: { 'exchange.processed': 'Итог: {count}' } })
  expect(i18n._({ id: 'exchange.processed', values: { count: [{ kind: 'message', key: 'planning.capacity' }, '2.00'] } }))
    .toBe('Итог: Вместимость и 2.00')
  applyTranslations(i18n, undefined)
})

it('keeps factory keys, named arguments and references valid in both interface languages', () => {
  const { en, ru } = factoryMessages
  expect(Object.keys(ru).sort()).toEqual(Object.keys(en).sort())
  expect(validateCatalog(en, ru)).toEqual({})
  expect(validateCatalog(ru, en)).toEqual({})
})

it('resolves component and shared IDs on every call across installation changes', () => {
  const local = componentI18n('en', 'app', 'primitives', 'fields')
  const session = createI18n(['en'])
  expect(local._('themeChoice')).toBe('Theme')
  applyTranslations(session, { en: { 'primitives.themeChoice': '{@auth.login}', 'auth.login': 'Account' } })
  expect(local._('themeChoice')).toBe('Account')
  expect(local._('auth.login')).toBe('Account')
  applyTranslations(session, undefined)
  expect(local._('themeChoice')).toBe('Theme')
})
