import { describe, expect, it } from 'vitest';
import { bulkEditableFields, bulkFieldValue } from '@core/records/bulk-edit-fields';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { DraftInput } from '@core/forms/record-draft';
import { field, object, runtime } from './fixtures';

function value(descriptor: FieldDescriptor, action: 'change' | 'clear', input: DraftInput = '') {
  return bulkFieldValue(descriptor, action, { state: 'value', input }, runtime, 'UTC', 'ru');
}
describe('bulk record field edits', () => {
  it('only offers readable writable fields present in the patch contract', () => {
    const model = object([
      field('title'),
      field('computed', 'integer', { computed: true }),
      field('secret', 'short_text', { hidden: true }),
      field('protected', 'short_text', { api: { read: true, write: false } }),
      field('once', 'short_text', { editability: 'read_only_after_create' }),
      field('missing'),
      field('members', 'relation_many'),
    ]);
    delete model.valuesSchemas.patch.properties.missing;
    expect(bulkEditableFields(model).map((item) => item.key)).toEqual(['title']);
  });
  it('produces typed values including false, zero, exact decimals and references', () => {
    expect(value(field('active', 'boolean'), 'change', false)).toBe(false);
    expect(value(field('count', 'integer'), 'change', '0')).toBe(0);
    expect(value(field('amount', 'decimal'), 'change', '123456789012345678.10')).toBe(
      '123456789012345678.10',
    );
    expect(value(field('owner', 'relation'), 'change', '"user-id"')).toBe('user-id');
  });
  it('clears optional values explicitly using the shared scalar and collection contracts', () => {
    expect(value(field(), 'clear', 'old')).toBeNull();
    expect(value(field('tags', 'relation_many'), 'clear')).toEqual([]);
    expect(() => value(field('title', 'short_text', { required: true }), 'clear')).toThrow(
      'required',
    );
    expect(() =>
      value(field('enabled', 'boolean', { config: { nullable: false } }), 'clear'),
    ).toThrow('required');
    expect(() => value(field('owner', 'relation'), 'change', 'null')).toThrow('required');
    expect(() => value(field('tags', 'relation_many'), 'change', '[]')).toThrow('required');
  });
});
