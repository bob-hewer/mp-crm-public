import { expect, test } from 'vitest'
import examples from '../resources/message-ref-cases.json'
import { renderMessage, validateCatalog, type MessageRef } from './message-ref'

test('shared message contract', () => {
  for (const locale of ['en', 'ru'] as const) {
    for (const item of examples.cases) {
      expect(renderMessage(item.ref as MessageRef, {
        locale, factory: examples[locale],
        label: target => target.path[0] === 'amount' ? '{value}' : undefined,
      })).toBe(item[locale])
    }
  }
})


test('report all invalid edits by key before saving', () => {
  const factory = { ...examples.en, loop: 'Hello', other: 'Text' }
  expect(validateCatalog(factory, { ...examples.ru, at: '{reason} {field}' })).toEqual({})
  expect(validateCatalog(factory, {
    loop: '{@other}', other: '{@loop}', max: '{amount}', at: '{reason}',
    subject: '{@missing}', count: '{n|one|two}',
  })).toEqual({ loop: 'cycle', other: 'cycle', max: 'parameters', at: 'parameters', subject: 'reference', summary: 'reference', count: 'plural' })
})

test('reject invalid descriptors including unused arguments and cycles before rendering', () => {
  const context = { locale: 'en', factory: examples.en }
  const cycle = { kind: 'message', key: 'subject', params: {} } as const
  Object.assign(cycle.params, { recurse: cycle })
  for (const arg of [cycle, NaN, Infinity, { field: 'secret' }, Array(33).fill(1), 'я'.repeat(8193)]) {
    expect(renderMessage({ key: 'subject', params: { unused: arg } } as MessageRef, context)).toBe('—')
  }
  const params = Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['key' + i, i]))
  expect(renderMessage({ key: 'subject', params }, context)).toBe('—')
  expect(renderMessage({ key: 'max', params: { value: 'a'.repeat(16384) } }, context)).toBe('—')
})

test('a pair needs one separator and fits the same 256 steps as on the server', () => {
  const context = { locale: 'en', factory: { 'crm.listPair': ' and ', pair: '{p}'.repeat(252) } }
  expect(renderMessage({ key: 'pair', params: { p: ['A', 'B'] } }, context)).toBe('A and B'.repeat(252))
  context.factory.pair += '{p}'
  expect(renderMessage({ key: 'pair', params: { p: ['A', 'B'] } }, context)).toBe('—')
})
