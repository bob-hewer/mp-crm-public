import { describe, expect, it } from 'vitest';
import { miniTableColumns } from '@core/layouts/mini-table';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { object, field } from './fixtures';

const widget: LayoutWidget = {
  id: 'services',
  kind: 'relation',
  field: 'services',
  x: 0,
  y: 0,
  width: 12,
  height: 4,
  view: { views: ['table'], columns: ['amount'] },
};
function target() {
  return {
    ...object([field('name'), field('amount', 'decimal'), field('secret')]),
    detailLayout: {
      formatVersion: 4 as const,
      entity: 'WorkItem',
      kind: 'detail' as const,
      left: [],
      tabs: [{ id: 'details', widgets: [] }],
      startTab: 'details',
      miniTableDefaults: {
        standard: { columns: ['name'], widths: { name: 160 } },
        full: { columns: ['name', 'amount'], widths: { amount: 320 } },
      },
      miniTablePresets: {
        shared: { name: 'Shared services', columns: ['amount', 'name'], widths: { name: 480 } },
      },
    },
  };
}
describe('mini table columns', () => {
  it('keeps standard/full and full related-modal columns independent', () => {
    const metadata = target();
    expect(miniTableColumns(metadata, widget, 'standard')).toEqual({
      columns: ['name'],
      widths: { name: 160 },
    });
    expect(miniTableColumns(metadata, widget, 'full')).toEqual({
      columns: ['name', 'amount'],
      widths: { amount: 320 },
    });
    expect(widget.view!.columns).toEqual(['amount']);
  });
  it('resolves every preset reference through the one current target layout', () => {
    const metadata = target();
    const first = { ...widget, miniTable: { presets: { WorkItem: 'shared' } } };
    const second = { ...first, id: 'projectServices' };
    expect(miniTableColumns(metadata, first, 'standard')).toEqual(
      miniTableColumns(metadata, second, 'full'),
    );
    metadata.detailLayout.miniTablePresets.shared.widths.name = 640;
    expect(miniTableColumns(metadata, first, 'standard').widths?.name).toBe(640);
    expect(miniTableColumns(metadata, second, 'full').widths?.name).toBe(640);
  });
  it('never reintroduces an unreadable field from a saved preset', () => {
    const metadata = target();
    metadata.detailLayout.miniTablePresets.shared.columns = ['name', 'secret'];
    metadata.fields = metadata.fields.filter((item) => item.key !== 'secret');
    expect(
      miniTableColumns(
        metadata,
        { ...widget, miniTable: { presets: { WorkItem: 'shared' } } },
        'standard',
      ).columns,
    ).toEqual(['name']);
  });
  it('does not replace an unavailable saved preset with default columns', () => {
    expect(
      miniTableColumns(
        target(),
        { ...widget, miniTable: { presets: { WorkItem: 'missing' } } },
        'standard',
      ),
    ).toEqual({ columns: [], widths: {} });
  });
});
