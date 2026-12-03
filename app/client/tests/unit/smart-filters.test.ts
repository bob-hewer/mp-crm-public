import { expect, it, vi } from 'vitest';
import {
  creationChoices,
  creationDefaults,
  outsideTextFilter,
} from '@core/filters/creation-context';
import { selectionFilters, togglePreset } from '@core/filters/filter-selection';
import { field, object } from './fixtures';
import type { Filter } from '@core/records/contracts';
import type { RelationsApi } from '@core/relations/relations-api';
const eq = (field: string, value: string): Filter => ({ field, op: 'eq', value });
it('intersects finite filters and offers only the accessible client from a disjunction', async () => {
  const descriptor = object([field('client', 'relation'), field('studio')]);
  descriptor.relations = [
    {
      field: 'client',
      key: 'client',
      sourceObject: descriptor.key,
      kind: 'many_to_one',
      direction: 'forward',
      cardinality: 'one',
      relatedObjects: ['Client'],
    },
  ];
  const visible = '78ab4993-8516-4dc1-b87e-6c721f080361';
  const hidden = '99c4c365-11e9-4f0e-9e49-b70049cfa6b3';
  const candidates = vi.fn<RelationsApi['draftCandidates']>().mockResolvedValue({
    items: [
      {
        objectKey: 'Client',
        id: visible,
        version: 1,
        createdAt: 'now',
        updatedAt: 'now',
        createdBy: null,
        updatedBy: null,
        deletedAt: null,
        modelRevision: 'm',
        values: {},
        referenceLabel: 'Анна',
        referenceReadable: true,
      },
    ],
    total: 1,
    policyRevision: 1,
  });
  const choices = await creationChoices(
    descriptor,
    [
      { logic: 'or', filters: [eq('client', visible), eq('client', hidden)] },
      { field: 'studio', op: 'in', value: ['A', 'B'] },
      eq('studio', 'A'),
    ],
    { draftCandidates: candidates },
  );
  expect(candidates.mock.calls[0]?.at(-1)).toEqual([visible, hidden]);
  expect(choices.client).toEqual([{ value: visible, label: 'Анна' }]);
  expect(creationDefaults(choices)).toEqual({ client: visible, studio: 'A' });
});
it('permits an unmatched title and detects when an OR branch still matches', () => {
  const demo: Filter = { field: 'name', op: 'contains', value: 'демо' };
  expect(outsideTextFilter([demo], { name: 'Запись вокала' })).toBe(true);
  expect(
    outsideTextFilter(
      [{ logic: 'or', filters: [demo, { field: 'name', op: 'starts_with', value: 'запись' }] }],
      { name: 'Запись вокала' },
    ),
  ).toBe(false);
});
it('incremental tags combine, replacing tags clear manual and widget conditions, and a repeated click removes a tag', () => {
  const manual = eq('status', 'open');
  const widget = { id: 'widget', name: 'Виджет', filters: [eq('priority', 'high')] };
  const preset = { id: 'personal', name: 'Мои', filters: [eq('client', 'A')] };
  const active = togglePreset({ manual: [manual], active: [widget] }, preset, true);
  expect(selectionFilters(active)).toEqual([manual, ...widget.filters, ...preset.filters]);
  const replaced = togglePreset(active, { ...preset, id: 'replace' }, false);
  expect(selectionFilters(replaced)).toEqual(preset.filters);
  expect(selectionFilters(togglePreset(replaced, { ...preset, id: 'replace' }, false))).toEqual([]);
});
