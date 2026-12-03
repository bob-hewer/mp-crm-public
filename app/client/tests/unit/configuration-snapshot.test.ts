import { expect, it, vi } from 'vitest';
import { DraftSession } from '@platform/configuration/application/draft-session';
import { ConfigurationSnapshots } from '@platform/configuration/application/configuration-snapshot';
import {
  setEntityField,
  setEntity,
  copyEntityTranslation,
} from '@platform/configuration/application/source-operations';
import { bundle } from './fixtures';

it('normalizes absent optional properties like the JSON publication boundary', () => {
  const value = {
    optional: undefined,
    nested: { present: false, absent: undefined },
    items: [undefined, null],
  };
  const snapshots = new ConfigurationSnapshots();
  expect(snapshots.copy(value)).toEqual(JSON.parse(JSON.stringify(value)));
});

it('preserves unrelated object/layout identities and does not serialize dirty reads or state changes', () => {
  const session = new DraftSession('base', {
    ...bundle,
    entities: Array.from({ length: 100 }, (_, index) => ({
      ...bundle.entities[0]!,
      key: `Object${index}`,
    })),
  });
  const before = session.snapshot;
  const changed = setEntityField(before, 'Object50', 'extra', { type: 'integer' }, 'Extra', 'en');
  expect(changed.entities[0]).toBe(before.entities[0]);
  expect(changed.layouts).toBe(before.layouts);
  expect(before.entities[50]!.fields['extra']).toBeUndefined();
  const serialize = vi.spyOn(JSON, 'stringify');
  session.change(changed);
  for (let index = 0; index < 1000; index++) expect(session.dirty).toBe(true);
  expect(serialize).not.toHaveBeenCalled();
  serialize.mockRestore();
  expect(session.snapshot.entities[0]).toBe(before.entities[0]);
  expect(session.snapshot.layouts).toBe(before.layouts);
  expect(Object.isFrozen(session.snapshot.entities[50]!.fields)).toBe(true);
  session.change(before);
  expect(session.dirty).toBe(false);
});

it('keeps localized labels and a replacement object independent of other branches', () => {
  const session = new DraftSession('base', bundle);
  const before = session.snapshot;
  const next = copyEntityTranslation(before, 'en', before.entities[0]!.key);
  next.translations['en']!.entities[before.entities[0]!.key]!.fields['name'] = 'Changed';
  expect(next.entities).toBe(before.entities);
  expect(before.translations).not.toEqual(next.translations);
  const replacement = setEntity(before, { ...before.entities[0]!, archived: true });
  expect(replacement.translations).toBe(before.translations);
  expect(replacement.layouts).toBe(before.layouts);
});
