import { expect, it } from 'vitest';
import {
  rebaseConfiguration,
  resolveConfigurationConflict,
} from '@platform/configuration/application/configuration-rebase';
import { bundle } from './fixtures';

it('merges independent field edits and preserves both added objects without mutating sources', () => {
  const base = structuredClone(bundle);
  const local = structuredClone(base);
  const remote = structuredClone(base);
  local.entities[0]!.fields['local'] = { type: 'integer' };
  remote.entities[0]!.fields['remote'] = { type: 'short_text' };
  local.entities.push({ ...structuredClone(base.entities[0]!), key: 'Local' });
  remote.entities.push({ ...structuredClone(base.entities[0]!), key: 'Remote' });
  const result = rebaseConfiguration(base, local, remote);
  expect(result.conflicts).toEqual([]);
  expect(result.bundle.entities[0]!.fields).toMatchObject({
    local: { type: 'integer' },
    remote: { type: 'short_text' },
  });
  expect(result.bundle.entities.map((entity) => entity.key)).toContain('Local');
  expect(result.bundle.entities.map((entity) => entity.key)).toContain('Remote');
  expect(base).toEqual(bundle);
  expect(local.entities[0]!.fields['remote']).toBeUndefined();
});

it('keeps delete/update conflicts explicit and restores a deleted object only by choice', () => {
  const base = structuredClone(bundle);
  const local = { ...structuredClone(base), entities: [] };
  const remote = structuredClone(base);
  remote.entities[0]!.fields['remote'] = { type: 'short_text' };
  const result = rebaseConfiguration(base, local, remote);
  expect(result.bundle.entities).toEqual([]);
  expect(result.conflicts).toHaveLength(1);
  expect(
    resolveConfigurationConflict(result.bundle, result.conflicts[0]!, 'remote').entities,
  ).toEqual(remote.entities);
});

it('treats conflicting ordered collections atomically instead of guessing a new ordering', () => {
  const base = structuredClone(bundle);
  base.layouts = [
    { formatVersion: 3, entity: base.entities[0]!.key, kind: 'list', fields: ['a', 'b', 'c'] },
  ];
  const local = structuredClone(base);
  const remote = structuredClone(base);
  local.layouts[0]!.fields = ['b', 'a', 'c'];
  remote.layouts[0]!.fields = ['a', 'c', 'b'];
  const result = rebaseConfiguration(base, local, remote);
  expect(result.conflicts).toHaveLength(1);
  expect(result.conflicts[0]!.path.at(-1)).toBe('fields');
  expect(
    resolveConfigurationConflict(result.bundle, result.conflicts[0]!, 'remote').layouts,
  ).toEqual(remote.layouts);
});
