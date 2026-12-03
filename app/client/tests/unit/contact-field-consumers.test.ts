import { expect, it } from 'vitest';
import { setEntityField } from '@platform/configuration/application/source-operations';
import { compatible, referenceOptions } from '@platform/automations/application/reference-options';
import { bindingError } from '@platform/automations/application/workflow-expression';
import { newRollupCondition } from '@platform/configuration/application/rollup-filter';
import { bundle, field, object } from './fixtures';
import { compileFilters } from '@core/filters/filter-draft';
import { createFieldRuntime } from '../../src/bootstrap/register-fields';

it('adds the native unique index only when a new ordinary scalar email field is created', () => {
  const added = setEntityField(bundle, 'WorkItem', 'email', { type: 'email' }, 'Email', 'en');
  expect(added.entities[0]!.indexes).toEqual([
    { key: 'emailUnique', fields: ['email'], unique: true },
  ]);
  const changed = setEntityField(
    added,
    'WorkItem',
    'email',
    { type: 'email', required: true },
    'Mail',
    'en',
  );
  expect(changed.entities[0]!.indexes).toEqual(added.entities[0]!.indexes);
  const multiple = setEntityField(
    bundle,
    'WorkItem',
    'emails',
    { type: 'multi_email' },
    'Emails',
    'en',
  );
  expect(multiple.entities[0]!.indexes ?? []).toEqual([]);
});
it('does not reinstate an intentionally removed unique email index when editing its label', () => {
  const added = setEntityField(bundle, 'WorkItem', 'email', { type: 'email' }, 'Email', 'en');
  added.entities[0]!.indexes = [];
  expect(
    setEntityField(added, 'WorkItem', 'email', { type: 'email' }, 'Mail', 'en').entities[0]!
      .indexes,
  ).toEqual([]);
});

it('honors an explicit non-unique email choice while preserving existing ordinary and composite indexes', () => {
  const source = structuredClone(bundle);
  source.entities[0]!.indexes = [
    { key: 'emailSearch', fields: ['email'], method: 'gin_trgm' },
    { key: 'emailNameUnique', fields: ['email', 'name'], unique: true },
  ];
  const added = setEntityField(source, 'WorkItem', 'email', { type: 'email' }, 'Email', 'en', {
    unique: false,
  });
  expect(added.entities[0]!.indexes).toEqual(source.entities[0]!.indexes);
});

it('changes only single-field uniqueness and retains an existing index identity and search configuration', () => {
  const source = structuredClone(bundle);
  source.entities[0]!.fields['email'] = { type: 'email' };
  source.entities[0]!.indexes = [
    { key: 'customEmailKey', fields: ['email'], unique: true, method: 'btree' },
    { key: 'emailSearch', fields: ['email'], method: 'gin_trgm' },
    { key: 'emailNameUnique', fields: ['email', 'name'], unique: true },
  ];
  const changed = setEntityField(source, 'WorkItem', 'email', { type: 'email' }, 'Email', 'en', {
    unique: false,
  });
  expect(changed.entities[0]!.indexes).toEqual([
    { key: 'customEmailKey', fields: ['email'], unique: false, method: 'btree' },
    ...source.entities[0]!.indexes.slice(1),
  ]);
  const restored = setEntityField(changed, 'WorkItem', 'email', { type: 'email' }, 'Email', 'en', {
    unique: true,
  });
  expect(restored.entities[0]!.indexes).toEqual(source.entities[0]!.indexes);
});
it.each(['Customer', `C${'u'.repeat(55)}`])(
  'budgets generated unique index names for object %s and resolves truncated key collisions',
  (entityKey) => {
    const source = { ...bundle, entities: [{ ...bundle.entities[0]!, key: entityKey }] };
    const key = 'primaryNotificationNotificationNotificationNotificationEmail';
    const first = setEntityField(source, entityKey, key, { type: 'email' }, 'Email', 'en');
    const second = setEntityField(
      first,
      entityKey,
      key.replace('Email', 'Other'),
      { type: 'email' },
      'Other',
      'en',
    );
    const indexes = second.entities[0]!.indexes!;
    expect(indexes).toHaveLength(2);
    expect(new Set(indexes.map((index) => index.key)).size).toBe(2);
    for (const index of indexes) {
      expect(index.key).toMatch(/^[a-z][A-Za-z0-9]*$/);
      expect(`ix_${entityKey}_${index.key}`.length).toBeLessThanOrEqual(63);
    }
  },
);
it.each(['email', 'phone'])(
  'reuses %s text expressions but does not confuse them with a user relation',
  (kind) => {
    expect(bindingError({ $expr: '"user@example.com"' }, [], { kind })).toBeUndefined();
    expect(compatible({ kind }, { kind: 'short_text' })).toBe(true);
    expect(compatible({ kind }, { kind: 'relation', objects: ['User'] })).toBe(false);
  },
);
it.each(['multi_email', 'multi_phone'])(
  'treats %s as a typed collection throughout expressions and aggregates',
  (kind) => {
    expect(bindingError({ $expr: '["a", "b"]' }, [], { kind })).toBeUndefined();
    expect(bindingError({ $expr: '[]' }, [], { kind })).toBeUndefined();
    expect(compatible({ kind }, { kind: 'array' })).toBe(true);
    expect(compatible({ kind }, { kind: 'short_text' })).toBe(false);
    expect(
      referenceOptions([], [], true, undefined, { kind }).find((option) => option.value === 'item')
        ?.type,
    ).toEqual({ kind: kind === 'multi_email' ? 'email' : 'phone' });
    expect(newRollupCondition({ value: 'contacts', label: 'Contacts', type: kind }).kind).toBe(
      'array',
    );
  },
);

it.each(['email', 'phone', 'multi_email', 'multi_phone'])(
  'preserves exact %s query literals so malformed migrated values remain searchable',
  (type) => {
    const metadata = object([field('contact', type)]);
    const multiple = type.startsWith('multi_');
    const value = multiple ? [' old invalid ', 'UPPER@EXAMPLE.COM'] : ' old invalid ';
    expect(
      compileFilters(
        [
          {
            id: 'condition',
            field: 'contact',
            op: 'eq',
            input: multiple ? JSON.stringify(value) : String(value),
          },
        ],
        metadata,
        createFieldRuntime(),
        'UTC',
        'ru',
      ),
    ).toEqual([{ field: 'contact', op: 'eq', value }]);
  },
);
