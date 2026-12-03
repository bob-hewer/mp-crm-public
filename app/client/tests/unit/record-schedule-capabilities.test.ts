import { describe, expect, it } from 'vitest';
import {
  recordTableColumns,
  recordTableOrder,
  recordTableWidths,
  selectableTableColumns,
} from '@core/records/record-schedule';
import { recordCardHeaderField, schedulePlacementLayout } from '@core/records/record-detail-layout';
import { field, object } from './fixtures';

describe('schedule grouping follows the available presentation', () => {
  const starts = field('starts', 'datetime', { schedulePart: true });
  const ends = field('ends', 'datetime', { schedulePart: true });
  const deadline = field('deadline', 'datetime', { schedulePart: true });

  it('keeps independently readable list fields when permissions withhold the group', () => {
    const metadata = object([field('name'), starts, deadline]);
    expect(recordTableColumns(metadata, ['name', 'starts', 'deadline'])).toEqual([
      'name',
      'starts',
      'deadline',
    ]);
    expect(recordCardHeaderField(starts, 'crm', metadata)).toBe(false);
    expect(recordCardHeaderField(deadline, 'crm', metadata)).toBe(false);
  });

  it('keeps the dedicated component for an available complete schedule', () => {
    const metadata = object([field('name'), starts, ends, deadline]);
    metadata.ui.schedule = {
      enabled: true,
      defaultView: 'week',
      startField: 'starts',
      endField: 'ends',
    };
    metadata.ui.taskDeadlineField = 'deadline';
    expect(recordTableColumns(metadata, ['name', 'ends', 'deadline', 'starts'])).toEqual([
      'name',
      'starts',
    ]);
    expect(recordCardHeaderField(starts, 'crm', metadata)).toBe(true);
    expect(recordCardHeaderField(deadline, 'crm', metadata)).toBe(true);
  });

  it('keeps an archived or unrelated mapped field independent of the active group', () => {
    const archived = field('oldStart', 'datetime', { schedulePart: true });
    const metadata = object([starts, ends, archived]);
    metadata.ui.schedule = {
      enabled: true,
      defaultView: 'week',
      startField: 'starts',
      endField: 'ends',
    };
    expect(recordTableColumns(metadata, ['oldStart', 'starts'])).toEqual(['oldStart', 'starts']);
    expect(recordCardHeaderField(archived, 'crm', metadata)).toBe(false);
  });
});

it('includes the grouped schedule even when its component fields are hidden from ordinary lists', () => {
  const starts = field('starts', 'datetime', { schedulePart: true });
  const ends = field('ends', 'datetime', { schedulePart: true });
  starts.presentation.list = false;
  ends.presentation.list = false;
  const metadata = object([field('name'), starts, ends]);
  metadata.ui.schedule = {
    enabled: true,
    defaultView: 'week',
    startField: 'starts',
    endField: 'ends',
  };
  expect(recordTableColumns(metadata, ['name', 'ends', 'starts'])).toEqual(['name', 'starts']);
  expect(recordTableOrder(metadata, ['ends', 'name', 'starts'])).toEqual(['starts', 'name']);
  expect(recordTableWidths(metadata, { ends: 260 })).toEqual({ starts: 260 });
  expect(recordTableWidths(metadata, { starts: 240, ends: 260 })).toEqual({ starts: 240 });
});

it('offers later stage indicators without forcing them into the published order', () => {
  const descriptor = object([
    field('name'),
    field('arrival', 'datetime', { config: { pipelineRole: 'enteredAt' } }),
    field('elapsed', 'duration', { config: { pipelineRole: 'duration' } }),
    field('private'),
  ]);
  expect(selectableTableColumns(descriptor, ['name'])).toEqual(['name', 'arrival', 'elapsed']);
  expect(recordTableColumns(descriptor, ['name'])).toEqual(['name']);
});

it('reclaims obsolete schedule placements in both variants before filling free row slots', () => {
  const descriptor = object([
    field('start', 'date', { schedulePart: true }),
    field('end', 'date', { schedulePart: true }),
    field('name'),
  ]);
  descriptor.ui.schedule = {
    enabled: true,
    defaultView: 'week',
    startField: 'start',
    endField: 'end',
  };
  const widgets = ['name', 'end', 'start'].map((key) => ({
    id: key,
    kind: 'field' as const,
    field: key,
    x: 0,
    y: 0,
    width: 4,
    height: 1,
  }));
  const tabs = [
    {
      id: 'section',
      title: 'Fields',
      widgets,
      rows: [{ id: 'row', widgetIds: ['name', 'end', 'start'] }],
    },
  ];
  const layout = {
    entity: 'Example',
    kind: 'detail' as const,
    formatVersion: 5 as const,
    tabs,
    fullLayout: {
      tabs,
      cardTabs: [{ id: 'tab', sectionIds: ['section'] }],
      startCardTab: 'tab',
      startTab: 'section',
      main: { id: 'main', kind: 'group' as const, x: 0, y: 0, width: 12, height: 1, children: [] },
    },
  };
  const result = schedulePlacementLayout(layout, descriptor);
  for (const section of [result.tabs![0]!, result.fullLayout!.tabs[0]!]) {
    expect(section.widgets.map((item) => item.field)).toEqual(['name', 'start']);
    expect(section.rows![0]!.widgetIds).toEqual(['name', 'start']);
  }
  expect(descriptor.fields.map((item) => item.key)).toContain('end');
});
