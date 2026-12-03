import { describe, expect, it } from 'vitest';
import { RecordsApi } from '@core/records/records-api';
import type { FieldValueRequest } from '@core/fields/field-value-snapshot';

const input: FieldValueRequest = {
  objectKey: 'Order',
  recordId: '00000000-0000-4000-8000-000000000001',
  fieldKey: 'contacts',
  expectedVersion: 3,
  modelRevision: 'a'.repeat(64),
  policyRevision: 2,
};

describe('complete field-value snapshot transport', () => {
  it('keeps the field/version proof and accepts a full selection beyond a page', async () => {
    const ids = Array.from({ length: 1000 }, () => crypto.randomUUID());
    const api = new RecordsApi({
      async request(path, decoder, options) {
        expect(path).toBe('/api/field-values/snapshot');
        expect(options?.body).toEqual(input);
        return decoder.parse({
          ...input,
          atVersion: input.expectedVersion,
          value: ids,
        });
      },
    });
    expect((await api.fieldValue(input)).value).toEqual(ids);
  });

  it.each([
    { atVersion: input.expectedVersion + 1 },
    { policyRevision: input.policyRevision + 1 },
    { modelRevision: 'b'.repeat(64) },
    { fieldKey: 'different' },
    { recordId: '00000000-0000-4000-8000-000000000002' },
    { objectKey: 'Different' },
    { value: ['invalid'] },
  ])('rejects a snapshot with a mismatching proof: %s', async (changed) => {
    const api = new RecordsApi({
      async request(_path, decoder) {
        return decoder.parse({
          ...input,
          atVersion: input.expectedVersion,
          value: [],
          ...changed,
        });
      },
    });
    await expect(api.fieldValue(input)).rejects.toThrow();
  });
});
