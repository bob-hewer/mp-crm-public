import { describe, expect, it } from 'vitest';
import {
  fieldSettingsPolicy,
  readableSourceFields,
} from '@platform/configuration/application/source-field-catalogue';
import { sourceFieldDescriptor } from '@platform/configuration/application/source-field-descriptor';
import type { FieldSource } from '@platform/configuration/application/contracts';
import { bundle } from './fixtures';

const envelopeFields: Record<string, FieldSource> = Object.fromEntries(
  ['createdBy', 'updatedBy'].map((key) => [
    key,
    {
      type: 'short_text',
      storage: 'envelope',
      editability: 'read_only',
      config: { referenceTarget: 'User' },
      api: { read: true, write: false },
    },
  ]),
);
const capabilities = {
  fieldSettingsPolicy: {
    '*': {
      createdBy: { allowedPaths: ['showInFeed'] },
      updatedBy: { allowedPaths: ['showInFeed'] },
    },
  },
};

describe('legacy ordinary fields sharing audit author names', () => {
  it.each([
    ['createdBy', { type: 'short_text', defaultValue: 'Imported author' }],
    ['updatedBy', { type: 'short_text', storage: 'column' }],
    ['createdBy', { type: 'relation', storage: 'relation' }],
    ['updatedBy', { type: 'short_text', storage: 'virtual' }],
  ] as const)(
    'keeps declared %s storage and settings independent of the audit envelope',
    (key, source) => {
      const entity = {
        ...bundle.entities[0]!,
        fields: { name: { type: 'short_text' }, [key]: source },
      };
      const projected = readableSourceFields(entity, envelopeFields)[key]!;
      expect(projected).toEqual(source);
      expect(projected.config?.['referenceTarget']).toBeUndefined();
      expect(sourceFieldDescriptor(key, projected).storage).not.toBe('envelope');
    },
  );

  it.each(['createdBy', 'updatedBy'])(
    'does not protect an ordinary %s field using the wildcard envelope policy',
    (key) => {
      expect(
        fieldSettingsPolicy(capabilities, 'WorkItem', key, { type: 'short_text' }),
      ).toBeUndefined();
    },
  );

  it('retains an explicitly protected factory field policy', () => {
    const factory = { allowedPaths: ['presentation.detail'] };
    expect(
      fieldSettingsPolicy(
        {
          fieldSettingsPolicy: {
            ...capabilities.fieldSettingsPolicy,
            User: { createdBy: factory },
          },
        },
        'User',
        'createdBy',
        { type: 'short_text' },
      ),
    ).toEqual(factory);
    expect(fieldSettingsPolicy(capabilities, 'WorkItem', 'createdBy')).toEqual({
      allowedPaths: ['showInFeed'],
    });
    expect(
      fieldSettingsPolicy(capabilities, 'WorkItem', 'updatedBy', envelopeFields['updatedBy']),
    ).toEqual({ allowedPaths: ['showInFeed'] });
  });
});
