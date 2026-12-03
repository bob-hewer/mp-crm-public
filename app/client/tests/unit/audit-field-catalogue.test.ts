import { describe, expect, it } from 'vitest';
import {
  defaultCardLayout,
  layoutDescriptors,
  recordFieldValue,
} from '@core/layouts/record-layout';
import { recordSchema } from '@core/records/contracts';
import { referenceOptions, compatible } from '@platform/automations/application/reference-options';
import { calculationPathChoices } from '@platform/configuration/application/calculation-paths';
import type {
  ConfigurationBundle,
  FieldSource,
} from '@platform/configuration/application/contracts';
import { field, object } from './fixtures';

const envelopeFields: Record<string, FieldSource> = {
  createdAt: { type: 'datetime', storage: 'envelope', editability: 'read_only' },
  updatedAt: { type: 'datetime', storage: 'envelope', editability: 'read_only' },
  createdBy: {
    type: 'short_text',
    storage: 'envelope',
    editability: 'read_only',
    config: { referenceTarget: 'User' },
  },
  updatedBy: {
    type: 'short_text',
    storage: 'envelope',
    editability: 'read_only',
    config: { referenceTarget: 'User' },
  },
};
function audit(key: keyof typeof envelopeFields) {
  const source = envelopeFields[key]!;
  return field(key, source.type, {
    storage: 'envelope',
    editability: 'read_only',
    configuredEditability: 'read_only',
    writable: false,
    uiEditable: false,
    inlineEditable: false,
    copyable: false,
    api: { read: true, write: false },
    config: source.config ?? {},
  });
}
const record = {
  objectKey: 'WorkItem',
  id: '00000000-0000-4000-8000-000000000001',
  version: 1,
  values: { name: 'Example', createdAt: 'shadow value' },
  deletedAt: null,
  createdAt: '2026-11-28T10:00:00Z',
  updatedAt: '2026-11-28T11:00:00Z',
  createdBy: '00000000-0000-4000-8000-000000000002',
  updatedBy: null,
};

describe('the readable audit field contract', () => {
  it('keeps the default audit block without duplicating canonical fields in the ordinary block', () => {
    const layout = defaultCardLayout('WorkItem', 'detail', [
      field('name'),
      ...Object.keys(envelopeFields).map(audit),
    ]);
    const mainFields = layout.blocks
      ?.find((block) => block.key === 'main')
      ?.rows.flatMap((row) => row.columns.flatMap((column) => column.fields));
    expect(mainFields).toEqual(['name']);
    expect(
      layout.blocks
        ?.find((block) => block.key === 'audit')
        ?.rows.flatMap((row) => row.columns.flatMap((column) => column.fields)),
    ).toEqual(['$createdAt', '$createdBy', '$updatedAt', '$updatedBy']);
  });
  it('reads canonical audit fields and saved card aliases from the envelope', () => {
    expect(recordFieldValue(audit('createdAt'), record)).toBe(record.createdAt);
    expect(recordFieldValue({ ...audit('createdAt'), key: '$createdAt' }, record)).toBe(
      record.createdAt,
    );
    expect(recordFieldValue(audit('createdBy'), record)).toBe(record.createdBy);
    expect(recordFieldValue(field('name'), record)).toBe('Example');
  });

  it('creates layout aliases only for readable published audit descriptors', () => {
    const canonical = audit('createdAt');
    expect(layoutDescriptors([canonical]).find((item) => item.key === '$createdAt')).toEqual({
      ...canonical,
      key: '$createdAt',
    });
    expect(layoutDescriptors([])).toEqual([]);
    expect(layoutDescriptors([field('name')]).some((item) => item.key === '$createdBy')).toBe(
      false,
    );
  });

  it('accepts an authorized record payload that omits inaccessible audit values', () => {
    const { createdAt, updatedAt, createdBy, updatedBy, ...restricted } = record;
    expect([createdAt, updatedAt, createdBy, updatedBy]).toHaveLength(4);
    const parsed = recordSchema.safeParse(restricted);
    expect(parsed.success).toBe(true);
    if (parsed.success) expect(Object.hasOwn(parsed.data, 'createdAt')).toBe(false);
  });

  it('maps workflow envelope outputs by their actual path and author identity type', () => {
    const options = referenceOptions(
      [
        {
          id: 'read',
          kind: 'read',
          label: 'Read',
          position: { x: 0, y: 0 },
          config: { objectKey: 'WorkItem', recordId: record.id },
        },
      ],
      [object([field('name'), audit('createdAt'), audit('createdBy')])],
      false,
    );
    expect(options.find((item) => item.value === 'steps.read.createdAt')?.type).toEqual({
      kind: 'datetime',
    });
    const author = options.find((item) => item.value === 'steps.read.createdBy')?.type;
    expect(author).toEqual({ kind: 'record_id', objects: ['User'] });
    expect(compatible(author, { kind: 'relation', objects: ['User'] })).toBe(true);
    expect(options.some((item) => item.value === 'steps.read.values.createdAt')).toBe(false);
    expect(options.some((item) => item.value === 'steps.read.values.name')).toBe(true);
  });

  it('includes backend envelope definitions in direct and related calculation paths', () => {
    const source: ConfigurationBundle = {
      formatVersion: 1,
      navigation: [],
      translations: {},
      layouts: [],
      entities: [
        {
          formatVersion: 2,
          key: 'Parent',
          titleField: 'name',
          fields: { name: { type: 'short_text' }, children: { type: 'relation_many' } },
          relations: {
            children: { kind: 'one_to_many', sourceField: 'children', target: 'Child' },
          },
        },
        {
          formatVersion: 2,
          key: 'Child',
          titleField: 'name',
          fields: { name: { type: 'short_text' } },
        },
      ],
    };
    const choices = calculationPathChoices(
      source,
      source.entities[0]!,
      (_, key) => key,
      envelopeFields,
    );
    expect(choices.find((item) => item.value === 'createdAt')).toMatchObject({
      type: 'datetime',
      many: false,
    });
    expect(choices.find((item) => item.value === 'children.updatedAt')).toMatchObject({
      type: 'datetime',
      many: true,
    });
    expect(choices.find((item) => item.value === 'children.createdBy')).toMatchObject({
      type: 'short_text',
      config: { referenceTarget: 'User' },
    });
    expect(source.entities[0]?.fields.createdAt).toBeUndefined();
  });
});
