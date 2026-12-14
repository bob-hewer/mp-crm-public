import { describe, expect, it } from 'vitest'
import { checkInput, requiredState, unfamiliarZone, type EditorField } from './validation'

describe('local checks before submitting an edit', () => {
  it('distinguishes an unfamiliar domain suffix from a syntax error', () => {
    expect(unfamiliarZone('url', 'http://Example.orgsdvsdvsdv:8080/a.org')).toBe('.orgsdvsdvsdv')
    expect(unfamiliarZone('email', 'studio@example.orgваиваиватв')).toBe('.orgваиваиватв')
    expect(unfamiliarZone('email', 'me@пример.рф')).toBeUndefined()
    expect(unfamiliarZone('url', 'https://example.museum')).toBeUndefined()
    expect(unfamiliarZone('url', 'https://127.0.0.1')).toBeUndefined()
    expect(unfamiliarZone('url', 'https://local')).toBeUndefined()
  })

  it('checks international lengths before the optional number range advisory', () => {
    const field = { type: 'phone' }
    expect(checkInput(field, '')).toEqual({ status: 'ok', value: null })
    expect(checkInput(field, '+')).toMatchObject({ status: 'incomplete' })
    expect(checkInput(field, '+7')).toMatchObject({ status: 'incomplete' })
    for (const [value, reason] of [
      ['+7999', 'TOO_SHORT'], ['+3312', 'TOO_SHORT'], ['+12', 'TOO_SHORT'],
      ['+9991234', 'INVALID_COUNTRY'], ['+123456789012345', 'TOO_LONG'],
    ]) {
      expect(checkInput(field, value)).toMatchObject({ status: 'invalid', code: 'invalid_phone', params: { reason } })
    }
    for (const value of ['+79991234567', '+77771234567', '+33123456789', '+4930123456', '+12025550129']) {
      expect(checkInput(field, value)).toEqual({ status: 'ok', value })
    }
    expect(checkInput(field, '+12005550123')).toEqual({
      status: 'ok', value: '+12005550123', warning: { code: 'phoneRange' },
    })
    expect(checkInput({ ...field, settings: { maxLength: 11 } }, '+12005550123')).toMatchObject({ code: 'max_length' })
  })

  it('checks shared codes, trunk prefixes, non-geographic numbers and gaps in possible lengths', () => {
    const field = { type: 'phone' }
    for (const value of ['+13101234', '+330123456789', '+80012345678']) {
      expect(checkInput(field, value)).toEqual({ status: 'ok', value })
    }
    for (const value of ['+13111234', '+44162412345']) {
      expect(checkInput(field, value)).toMatchObject({ status: 'invalid', code: 'invalid_phone' })
    }
    // A min/max interval would accept seven subscriber digits for +376.
    expect(checkInput(field, '+376222222')).toMatchObject({ status: 'ok' })
    expect(checkInput(field, '+3762222222')).toMatchObject({
      status: 'invalid', code: 'invalid_phone', params: { reason: 'INVALID_LENGTH' },
    })
    expect(checkInput(field, '+37622222222')).toMatchObject({ status: 'ok' })
  })

  it('preserves the phone row index and prioritizes errors over earlier warnings', () => {
    const field = { type: 'multi_phone' }
    const values = ['+12025550129', '+12005550123']
    expect(checkInput(field, values)).toEqual({ status: 'ok', value: values, warning: { code: 'phoneRange', index: 1 } })
    expect(checkInput(field, [...values, '+3312'])).toMatchObject({ status: 'invalid', code: 'invalid_phone', index: 2 })
  })

  it('distinguishes clearing from incomplete input and keeps user text separate from parsed values', () => {
    const field = { type: 'integer', settings: { min: 0 } }
    expect(checkInput(field, '')).toEqual({ status: 'ok', value: null })
    expect(checkInput(field, '-')).toMatchObject({ status: 'incomplete' })
    expect(checkInput(field, '0')).toEqual({ status: 'ok', value: 0 })
    expect(checkInput(field, '-1')).toMatchObject({ status: 'invalid', code: 'min', params: { min: 0 } })
    expect(checkInput(field, '9007199254740992')).toMatchObject({ code: 'integer_range' })
    expect(checkInput({ type: 'duration' }, '315576001')).toMatchObject({ code: 'duration_range' })
    expect(checkInput({ type: 'boolean', settings: { required: true } }, false)).toMatchObject({ value: false })
  })

  it('distinguishes an unfinished decimal comma from an exact, scaled wire value', () => {
    const field = { type: 'decimal', settings: { precision: 2 } }
    expect(checkInput(field, '12,')).toMatchObject({ status: 'incomplete' })
    expect(checkInput(field, '12,30')).toEqual({ status: 'ok', value: '12.30' })
    expect(checkInput(field, '-9007199254740992,01')).toEqual({ status: 'ok', value: '-9007199254740992.01' })
    expect(checkInput(field, '12,345')).toMatchObject({ code: 'precision', params: { precision: 2 } })
    for (const value of ['1,2.3', '1.2,3', '1,2,3']) {
      expect(checkInput(field, value)).toMatchObject({ code: 'invalid_decimal' })
    }
    expect(checkInput({ type: 'integer' }, '12,30')).toMatchObject({ code: 'invalid_integer' })
  })

  it('preserves fractional zeros and compares exact decimals past safe integer precision', () => {
    const field = { type: 'decimal', settings: { min: '-9007199254740992.01', max: '9007199254740992.01', precision: 2 } }
    for (const value of ['1.00', '-9007199254740992.01', '9007199254740992.01']) {
      expect(checkInput(field, value)).toEqual({ status: 'ok', value })
    }
    expect(checkInput(field, '9007199254740992.02')).toMatchObject({ code: 'max' })
    expect(checkInput(field, '-9007199254740992.02')).toMatchObject({ code: 'min' })
    expect(checkInput(field, '1.000')).toMatchObject({ code: 'precision', params: { precision: 2 } })
    expect(checkInput(field, '1.')).toMatchObject({ status: 'incomplete' })
    for (const value of ['01', '.1', '1e3', '1'.repeat(1001)]) {
      expect(checkInput(field, value)).toMatchObject({ code: 'invalid_decimal' })
    }
    expect(checkInput({ type: 'decimal', settings: { min: 0.1 } }, '0.2')).toEqual({ status: 'unresolved' })
  })

  it('normalizes contacts and counts Unicode code points without trimming ordinary text', () => {
    expect(checkInput({ type: 'email' }, '  Music@EXAMPLE.ORG ')).toEqual({ status: 'ok', value: 'Music@example.org' })
    expect(checkInput({ type: 'phone' }, ' +12025550129 ')).toEqual({ status: 'ok', value: '+12025550129' })
    expect(checkInput({ type: 'phone' }, '+012')).toMatchObject({ code: 'invalid_phone' })
    expect(checkInput({ type: 'short_text', settings: { maxLength: 3 } }, ' 🎧 ')).toMatchObject({ value: ' 🎧 ' })
    expect(checkInput({ type: 'short_text', settings: { minLength: 2 } }, '🎧')).toMatchObject({ code: 'min_length' })
    expect(checkInput({ type: 'short_text', settings: { required: true } }, '   ')).toMatchObject({ code: 'required' })
    expect(checkInput({ type: 'url' }, 'ftp://example.org')).toMatchObject({ code: 'invalid_url' })
    expect(checkInput({ type: 'url' }, ' https://example.org/a ')).toMatchObject({ value: 'https://example.org/a' })
  })

  it('flips the original requirement using readable values and never assumes a missing dependency is null', () => {
    const field: EditorField = { type: 'email', rules: { required: [{ field: 'send', op: 'eq', value: true }] } }
    expect(requiredState(field, { send: true })).toBe(true)
    expect(checkInput(field, '', { send: true })).toMatchObject({ code: 'required' })
    expect(checkInput(field, '', { send: false })).toMatchObject({ value: null })
    expect(checkInput(field, '', {})).toEqual({ status: 'unresolved' })
    expect(requiredState({ ...field, settings: { required: true } }, { send: true })).toBe(false)
    for (const raw of ['5', '', null]) expect(checkInput({ type: 'lookup' }, raw)).toEqual({ status: 'unresolved' })
  })

  it('reports the submitted collection position and applies item limits after de-duplication', () => {
    const invalid = checkInput({ type: 'multi_phone' }, ['+12025550129', '+08'])
    expect(invalid).toMatchObject({ code: 'invalid_phone', index: 1 })
    const field = { type: 'multi_enum', settings: { options: ['mix', 'master'], maxItems: 1 } }
    expect(checkInput(field, ['mix', 'mix'])).toEqual({ status: 'ok', value: ['mix'] })
    expect(checkInput(field, ['mix', 'master'])).toMatchObject({ code: 'max_items', params: { maxItems: 1 } })
    expect(checkInput(field, Array(2049).fill('mix'))).toMatchObject({ code: 'max_items', params: { maxItems: 2048 } })
  })
})

describe('agreement with the Go record codecs', () => {
  it('accepts canonical integer tokens and normalizes signed zero, including durations', () => {
    for (const type of ['integer', 'duration']) {
      expect(checkInput({ type }, '-0')).toEqual({ status: 'ok', value: 0 })
      expect(checkInput({ type }, 42)).toEqual({ status: 'ok', value: 42 })
      for (const text of ['01', '-01', '+1', '1.0', '1e3']) {
        expect(checkInput({ type }, text)).toMatchObject({ code: 'invalid_integer' })
      }
    }
  })

  it('uses the Unicode White_Space set of Go TrimSpace for requiredness and contact normalization', () => {
    const required = { type: 'short_text', settings: { required: true } }
    expect(checkInput(required, '\u0085')).toMatchObject({ code: 'required' })
    expect(checkInput(required, '\uFEFF')).toEqual({ status: 'ok', value: '\uFEFF' })
    expect(checkInput({ type: 'phone' }, '\u0085+12025550129\u0085')).toMatchObject({ value: '+12025550129' })
    expect(checkInput({ type: 'phone' }, '\uFEFF+12025550129')).toMatchObject({ code: 'invalid_phone' })
    expect(checkInput({ type: 'email' }, 'Foo@EXAMPLE.ORG\u0085')).toMatchObject({ value: 'Foo@example.org' })
  })

  it('does not apply URL fragment or Unicode email assumptions from the browser to the Go parsers', () => {
    expect(checkInput({ type: 'url' }, 'https://host#fragment')).toMatchObject({ code: 'invalid_url' })
    for (const text of ['https://host/#fragment', 'https://host?a=1#fragment']) {
      expect(checkInput({ type: 'url' }, text)).toEqual({ status: 'ok', value: text })
    }
    expect(checkInput({ type: 'url' }, 'https://\u00a0.test')).toEqual({ status: 'unresolved' })
    expect(checkInput({ type: 'email' }, 'abc\u00a0@domain.org')).toEqual({ status: 'unresolved' })
  })

  it('distinguishes a missing member from invalid text, an omitted input and a cleared list', () => {
    const field = { type: 'string_array' }
    expect(checkInput(field, ['ok', null])).toMatchObject({ code: 'missing_attribute', index: 1 })
    expect(checkInput(field, ['ok', 42])).toMatchObject({ code: 'invalid_text', index: 1 })
    expect(checkInput(field, ['ok', undefined])).toEqual({ status: 'unresolved' })
    expect(checkInput(field, null)).toEqual({ status: 'ok', value: [] })
  })

  it('checks every required-rule dependency and defers unsupported predicates', () => {
    const stage = { field: 'stage', op: 'oneOf', value: ['work', 'review'] }
    const field = { type: 'short_text', rules: { required: [stage, { field: 'active', op: 'eq', value: true }] } }
    expect(requiredState(field, { stage: 'draft' })).toBeUndefined()
    expect(requiredState(field, { stage: 'work', active: true })).toBe(true)
    expect(requiredState(field, { stage: 'work', active: false })).toBe(false)
    for (const value of [[{ field: 'lookup' }], [null], ['work', false]]) {
      const field = { type: 'short_text', rules: { required: [{ ...stage, value }] } }
      expect(requiredState(field, { stage: 'work' })).toBeUndefined()
    }
  })

  it('retains a definite input error when resolving the complete rule is impossible', () => {
    const field = { type: 'integer', rules: { required: [{ field: 'private', op: 'eq', value: true }] } }
    expect(checkInput(field, '-')).toMatchObject({ status: 'incomplete' })
    expect(checkInput(field, '1.2')).toMatchObject({ code: 'invalid_integer' })
    expect(checkInput(field, '')).toEqual({ status: 'unresolved' })
    expect(checkInput(field, '12')).toEqual({ status: 'unresolved' })
    const custom = { type: 'integer', validation: { invalidWhen: [{ op: 'isNull', field: 'other' }] } }
    expect(checkInput(custom, '12')).toEqual({ status: 'unresolved' })
  })

  it('defers comparisons whose result depends on the type of the other field', () => {
    const required = (value: string) => [{ field: 'other', op: 'eq', value }]
    const decimal = { type: 'email', rules: { required: required('1.2') } }
    expect(requiredState(decimal, { other: '1.20' })).toBeUndefined()
    const time = { type: 'email', rules: { required: required('2026-01-02T03:04:05Z') } }
    expect(requiredState(time, { other: '2026-01-02T04:04:05+01:00' })).toBeUndefined()
  })

  it('does not claim static options are available when the current record can restrict them', () => {
    const options = ['new', { key: 'old', active: false }]
    const optionRules = [{ conditions: [], optionKeys: [] }]
    const field = { type: 'enum', settings: { options, allowCustomOptions: true }, optionRules }
    expect(checkInput(field, 'old')).toMatchObject({ code: 'option_unavailable' })
    expect(checkInput(field, 'new')).toEqual({ status: 'unresolved' })
    expect(checkInput({ ...field, type: 'multi_enum' }, ['new'])).toEqual({ status: 'unresolved' })
    expect(checkInput({ ...field, optionRules: [] }, 'custom')).toMatchObject({ value: 'custom' })
  })
})

describe('email and URL record values', () => {
  it('accepts plain international mailboxes and lowercases only the domain', () => {
    const field = { type: 'email' }
    for (const [source, expected] of [
      ['  A.B+invoice@EXAMPLE.ORG ', 'A.B+invoice@example.org'],
      ['User@LOCALHOST', 'User@localhost'],
      ['\u2003Иван.Петров@ПОЧТА.РФ\u00a0', 'Иван.Петров@почта.рф'],
      ['藝術@例子.測試', '藝術@例子.測試'],
      ['Foo@ΟΣ.gr', 'Foo@οσ.gr'],
    ]) expect(checkInput(field, source)).toEqual({ status: 'ok', value: expected })
    for (const text of ['person@[127.0.0.1]', 'person@[IPv6:::1]', 'name@İ.example']) {
      expect(checkInput(field, text)).toEqual({ status: 'unresolved' })
    }
  })

  it('rejects pasted display names, extra addresses and invalid dot atoms', () => {
    for (const text of [
      'Test <test@example.test>', '<test@example.test>', ' test@EXAMPLE.org (Test) ', 'mailto:a@b',
      'a@b, c@d', 'a;b@c', 'a b@c', 'a@b@c', 'a@', '@test', 'bad', 'Иван @письмо.рф',
      '.foo@example.org', 'foo.@example.org', 'a@.foo', 'a@foo.', 'a..b@host', 'a@host..test',
    ]) expect(checkInput({ type: 'email' }, text)).toMatchObject({ status: 'invalid', code: 'invalid_email' })
  })

  it('preserves the submitted URL, including escaped paths and the raw query string', () => {
    for (const text of [
      'HTTPS://Example.ORG:8443/path-a;b/42?query=hello+world&flag#section',
      'https://пример.рф/подборка товаров/музыка?название=трек №1',
      'http://localhost:3000/%D0%BF%D1%83%D1%82%D1%8C/%2f?q=%26',
      'https://example.org/a%20b#more', 'https://host?percent=100%', 'http://127.0.0.1:99999',
    ]) expect(checkInput({ type: 'url' }, '  ' + text + '\t')).toEqual({ status: 'ok', value: text })
    expect(checkInput({ type: 'url' }, 'https://user@host/path')).toEqual({ status: 'unresolved' })
  })

  it('rejects absent hosts, invalid ports, internal controls and malformed path escapes', () => {
    for (const text of [
      'file:///tmp/1', 'mailto:hi@host', 'example.com', '//host/path', 'https://', 'https:///path',
      'https://?q=1', 'https://:443', 'https://host name', 'https://host:port', 'http://site:-1',
      'https://host/path%2', 'https://host/a%XX?q=test', 'https://host/a\nb', 'https://host?q=a\tb',
    ]) expect(checkInput({ type: 'url' }, text)).toMatchObject({ status: 'invalid', code: 'invalid_url' })
  })

  it('normalizes each list member and reports the submitted index without deduplicating', () => {
    const email = { type: 'multi_email', settings: { minItems: 2, maxLength: 4 } }
    expect(checkInput(email, [' A@Б ', 'A@б'])).toEqual({ status: 'ok', value: ['A@б', 'A@б'] })
    expect(checkInput(email, ['a@b', 'xyz@имя'])).toMatchObject({ code: 'max_length', index: 1, params: { maxLength: 4 } })
    expect(checkInput(email, ['a@b', ''])).toMatchObject({ code: 'invalid_email', index: 1 })
    expect(checkInput(email, ['a@b'])).toMatchObject({ code: 'min_items', params: { minItems: 2 } })
    const urls = { type: 'multi_url' }
    const value = 'https://пример.рф/заказ%202'
    expect(checkInput(urls, [' ' + value, value])).toEqual({ status: 'ok', value: [value, value] })
    expect(checkInput(urls, [value, 'https://host/%'])).toMatchObject({ code: 'invalid_url', index: 1 })
    expect(checkInput(urls, null)).toEqual({ status: 'ok', value: [] })
  })
})
