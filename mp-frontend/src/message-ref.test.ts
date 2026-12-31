import { expect, test } from 'vitest'
import examples from '../resources/message-ref-cases.json'
import { renderMessage, validateCatalog, type MessageRef } from './message-ref'

test('shared message contract', () => {
  for (const locale of ['en', 'ru'] as const) {
    for (const item of examples.cases) {
      expect(renderMessage(item.ref as MessageRef, {
        locale, factory: examples[locale], overrides: item.overrides,
        label: target => target.path[0] === 'amount' ? '{value}' : undefined,
      })).toBe(item[locale])
    }
  }
})

test('a two-item list only requires its pair connector', () => {
  const factory = { fields: '{items}', 'crm.listPair': ' + ' }
  const ref = { key: 'fields', params: { items: ['A', 'B'] } }
  expect(renderMessage(ref, { locale: 'en', factory })).toBe('A + B')
})

test('a list connector occupies the next message level', () => {
  const context = { locale: 'en', factory: { text: '{value}', 'crm.listPair': ' + ' } }
  let ref: MessageRef = { key: 'text', params: { value: ['A', 'B'] } }
  for (let level = 2; level <= 8; level++) {
    ref = { key: 'text', params: { value: { kind: 'message', ...ref } } }
    expect(renderMessage(ref, context)).toBe(level < 8 ? 'A + B' : '—')
  }
})

test('a label resolver failure cannot replace the original error', () => {
  const field = { kind: 'label', target: { scope: 'record', path: ['amount'] } } as const
  expect(renderMessage({ key: 'at', params: { field } }, {
    locale: 'en', factory: { at: 'At {field}' }, label: () => { throw Error('caption unavailable') },
  })).toBe('—')
})

test('publication and rendering count one required atom even when the pattern repeats it', () => {
  const factory = { text: '{x}' }
  const ref = { key: 'text', params: { x: 'a' } }
  for (const count of [254, 255]) {
    const overrides = { text: '{x}'.repeat(count) }
    expect(validateCatalog(factory, overrides)).toEqual(count === 254 ? {} : { text: 'limit' })
    expect(renderMessage(ref, { locale: 'en', factory, overrides })).toBe(count === 254 ? 'a'.repeat(254) : '—')
  }
  const text = Array.from({ length: 33 }, (_, i) => '{x' + i + '}').join('')
  expect(validateCatalog({ text }, {})).toEqual({ text: 'limit' })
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
  const large = 'я'.repeat(8193)
  expect(renderMessage({ key: 'subject', params: { [large]: '' } }, context)).toBe('—')
  expect(renderMessage({ key: 'subject', params: {
    field: { kind: 'label', target: { scope: 'record', path: [large] } },
  } }, context)).toBe('—')
  expect(renderMessage({ key: 'max', params: { value: 'a'.repeat(16384) } }, context)).toBe('—')
})

test('a pair needs one separator and fits the same 256 steps as on the server', () => {
  const context = { locale: 'en', factory: { 'crm.listPair': ' and ', pair: '{p}'.repeat(252) } }
  expect(renderMessage({ key: 'pair', params: { p: ['A', 'B'] } }, context)).toBe('A and B'.repeat(252))
  context.factory.pair += '{p}'
  expect(renderMessage({ key: 'pair', params: { p: ['A', 'B'] } }, context)).toBe('—')
})
