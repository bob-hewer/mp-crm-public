import { expect, test } from 'vitest'
import { diagnosticEvent } from './diagnostics'
import { messageRef } from './message-ref-schema'

const target = { scope: 'record', objectKey: 'Order', path: ['amount'] }
const valid = { code: 'min', target, message: { key: 'min', params: { min: '10.00' } } }
const event = { eventId: '778c4c89-e825-438c-a0d9-3a67fbe8116a', code: 'VALIDATION_FAILED' }

test('label paths require keys while diagnostic targets can retain an empty pointer segment', () => {
  const pointer = { ...target, path: ['amount', ''] }
  const label = (path: string[]) => ({ key: 'at', params: { field: { kind: 'label', target: { ...target, path } } } })
  expect(messageRef.safeParse(label(Array(32).fill('key'))).success).toBe(true)
  expect(messageRef.safeParse(label(Array(33).fill('key'))).success).toBe(false)
  expect(messageRef.safeParse(label(pointer.path)).success).toBe(false)
  const payload = { ...event, reasons: [{ ...valid, target: pointer }] }
  expect(diagnosticEvent.parse(payload)).toEqual(payload)
})

test('oversized message arguments are rejected on receipt', () => {
  const large = 'я'.repeat(8193)
  for (const params of [
    Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['key' + i, i])),
    { field: { kind: 'label', target: { ...target, path: [large] } } },
    { value: large }, { [large]: true },
  ]) {
    const reason = { code: 'required', target, message: { key: 'at', params } }
    expect(diagnosticEvent.parse({ ...event, reasons: [reason] }).reasons[0].message).toEqual({ key: 'required' })
  }
})

test('a broken nested message keeps its reason, sibling messages and correlation', () => {
  const invalid = {
    code: 'required', target,
    message: { key: 'at', params: { reason: { kind: 'message', key: 'required', params: { fields: [['private']] } } } },
  }
  expect(diagnosticEvent.parse({ ...event, reasons: [invalid, valid] })).toEqual({
    ...event, reasons: [{ code: 'required', target, message: { key: 'required' } }, valid],
  })
})

test('count skipped reasons without losing an existing truncation or inventing an unknown count', () => {
  const payload = { ...event, reasons: [valid, { code: 'required' }], truncated: true }
  expect(diagnosticEvent.parse({ ...payload, additional: 3 })).toEqual({
    ...event, reasons: [valid], truncated: true, additional: 4,
  })
  expect(diagnosticEvent.parse(payload)).toEqual({ ...event, reasons: [valid], truncated: true })
})
