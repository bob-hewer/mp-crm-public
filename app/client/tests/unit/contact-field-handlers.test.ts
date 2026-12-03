import { describe, expect, it } from 'vitest';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';
import { compileDraft } from '@core/forms/record-draft';
import { FieldInputError } from '@core/fields/contracts';
import { field, object } from './fixtures';

const runtime = createFieldRuntime();
function contact(type: string, config: Record<string, unknown> = {}) {
  const descriptor = field('contact', type, { config });
  const context = { field: descriptor, timeZone: 'UTC', locale: 'ru' };
  const handler = runtime.resolve(descriptor).handler;
  return { descriptor, context, handler };
}

describe('contact field values', () => {
  it('normalizes email whitespace and the domain without rewriting the local part', () => {
    const { handler, context } = contact('email');
    expect(handler.fromInput('  Alice.Example+tag@EXAMPLE.COM  ', context)).toBe(
      'Alice.Example+tag@example.com',
    );
    expect(handler.toInput('old invalid address', context)).toBe('old invalid address');
    expect(handler.format('old invalid address', context)).toBe('old invalid address');
  });
  it.each(['without-at', 'name@', 'a b@example.com', 'a@example.com\nBcc:other@example.com'])(
    'rejects invalid email %s when that field is edited',
    (value) => {
      const { handler, context } = contact('email');
      expect(() => handler.fromInput(value, context)).toThrow(FieldInputError);
    },
  );
  it.each([
    ['+7 (987) 654-32-10', 'RU', '+79876543210'],
    ['8 (987) 654-32-10', 'RU', '+79876543210'],
    ['8 (987) 654-32-10', 'US', '+79876543210'],
    ['89991234567', 'BR', '+5589991234567'],
    ['79876543210', 'RU', '+79876543210'],
    ['9876543210', 'RU', '+79876543210'],
    ['+1 (213) 373-4253', 'RU', '+12133734253'],
    ['020 7946 0018', 'GB', '+442079460018'],
  ])('normalizes %s using country %s', (value, defaultCountry, canonical) => {
    const { handler, context } = contact('phone', { defaultCountry });
    expect(handler.fromInput(value, context)).toBe(canonical);
  });
  it('requires a real complete phone number and preserves invalid migrated text for correction', () => {
    const { handler, context } = contact('phone');
    expect(() => handler.fromInput('12345', context)).toThrow(FieldInputError);
    expect(() => handler.fromInput('+7123', context)).toThrow(FieldInputError);
    expect(handler.toInput('call the office', context)).toBe('call the office');
    expect(handler.format('call the office', context)).toBe('call the office');
  });
  it.each([
    ['compact', '+79876543210'],
    ['spaced', '+7 987 654 32 10'],
    ['parentheses', '+7 (987) 654-32-10'],
  ])('uses %s for display and copy without changing canonical storage', (displayFormat, text) => {
    const { handler, context } = contact('phone', { displayFormat });
    expect(handler.format('+79876543210', context)).toBe(text);
    expect(handler.toInput('+79876543210', context)).toBe('+79876543210');
  });
  it.each([
    ['multi_email', ['One@EXAMPLE.COM', 'two@example.com'], ['One@example.com', 'two@example.com']],
    ['multi_phone', ['+7 (987) 654-32-10', '+1 213 373 4253'], ['+79876543210', '+12133734253']],
  ])('normalizes every %s item and refuses partial success', (type, input, expected) => {
    const { handler, context } = contact(type);
    expect(handler.fromInput(JSON.stringify(input), context)).toEqual(expected);
    expect(() => handler.fromInput(JSON.stringify([...input, 'invalid']), context)).toThrow(
      FieldInputError,
    );
    expect(handler.toInput(['invalid old value'], context)).toBe('["invalid old value"]');
  });
  it('does not validate untouched migrated invalid fields during an unrelated edit', () => {
    const metadata = object([field('name'), field('email', 'email'), field('phone', 'phone')]);
    expect(
      compileDraft(
        metadata,
        { name: { state: 'value', input: 'After' } },
        { name: 'Before', email: 'old invalid email', phone: 'old phone' },
        runtime,
        'UTC',
        'ru',
        'form',
      ),
    ).toEqual({ values: { name: 'After' }, issues: [] });
    expect(
      compileDraft(
        metadata,
        { phone: { state: 'value', input: 'still invalid' } },
        { name: 'Before', phone: 'old phone' },
        runtime,
        'UTC',
        'ru',
      ).issues,
    ).toEqual([{ field: 'phone', code: 'invalidPhone' }]);
  });
});
