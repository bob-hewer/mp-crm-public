import { describe, expect, it } from 'vitest';
import {
  BooleanHandler,
  booleanMode,
  booleanNullable,
} from '@core/fields/handlers/boolean-handler';
import { draftValue } from '@core/forms/record-draft';
import { field, runtime } from './fixtures';

const handler = new BooleanHandler();
describe('boolean presentation and null semantics', () => {
  it('preserves null separately from false for the select', () => {
    const context = { field: field('active', 'boolean'), locale: 'ru', timeZone: 'UTC' };
    expect(handler.toInput(null, context)).toBe('');
    expect(handler.toInput(false, context)).toBe(false);
    expect(handler.fromInput('', context)).toBeNull();
    expect(booleanMode(context.field)).toBe('select');
  });
  it.each(['checkbox', 'switch'])(
    'keeps %s two-state even when a conditional rule makes it optional',
    (mode) => {
      const descriptor = field('active', 'boolean', { config: { displayMode: mode } });
      const context = { field: descriptor, locale: 'ru', timeZone: 'UTC' };
      expect(booleanNullable(descriptor)).toBe(false);
      expect(handler.toInput(null, context)).toBe(false);
      expect(handler.fromInput(true, context)).toBe(true);
      expect(() => handler.fromInput('', context)).toThrow();
      expect(() =>
        draftValue(descriptor, { input: '', state: 'null' }, runtime, 'UTC', 'ru', false),
      ).toThrow('required');
    },
  );
});
