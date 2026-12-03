import { describe, expect, it } from 'vitest';
import { cardTitleLayout } from '@core/layouts/widget-layout';
import { layoutFields, layoutSchema, type LayoutDocument } from '@core/layouts/contracts';
import { setEntity, newEntity } from '@platform/configuration/application/source-operations';
import { bundleSchema } from '@platform/configuration/application/contracts';

const layout: LayoutDocument = {
  formatVersion: 4,
  entity: 'WorkItem',
  kind: 'detail',
  startTab: 'details',
  main: {
    id: 'main',
    kind: 'group',
    x: 0,
    y: 0,
    width: 12,
    height: 1,
    children: [{ id: 'title', kind: 'field', field: 'name', x: 0, y: 0, width: 12, height: 1 }],
  },
  tabs: [
    {
      id: 'details',
      widgets: [
        { id: 'summary', kind: 'field', field: 'summary', x: 3, y: 2, width: 6, height: 2 },
      ],
    },
  ],
};

describe('configured card title', () => {
  it('removes title placements without modifying the source or other fields', () => {
    const result = cardTitleLayout(layout, 'name');
    expect(layoutFields(result)).toEqual(['summary']);
    expect(layoutFields(layout)).toEqual(['name', 'summary']);
    expect(layoutSchema.safeParse(result).success).toBe(true);
  });
  it('puts the former title in the exact placement of the new title', () => {
    const result = cardTitleLayout(layout, 'summary', 'name');
    expect(layoutFields(result)).toEqual(['name']);
    expect(result.tabs?.[0]?.widgets[0]).toEqual({ ...layout.tabs![0]!.widgets[0], field: 'name' });
    expect(layoutSchema.safeParse(result).success).toBe(true);
    expect(cardTitleLayout(result, 'summary')).toEqual(result);
  });
  it('swaps legacy card placements but preserves list and kanban layouts', () => {
    const legacy: LayoutDocument = {
      formatVersion: 3,
      entity: 'WorkItem',
      kind: 'compact',
      fields: ['name', 'summary', 'assignee'],
    };
    expect(cardTitleLayout(legacy, 'summary', 'name').fields).toEqual(['name', 'assignee']);
    for (const kind of ['list', 'kanban'] as const) {
      const source = { ...legacy, kind };
      expect(cardTitleLayout(source, 'summary', 'name')).toBe(source);
    }
  });
  it('persists the swap in the same configuration draft as the title change', () => {
    const entity = newEntity('WorkItem');
    entity.fields['summary'] = { type: 'short_text' };
    const bundle = bundleSchema.parse({
      formatVersion: 1,
      entities: [entity],
      layouts: [layout],
      translations: {},
      navigation: [],
    });
    const result = setEntity(bundle, { ...entity, titleField: 'summary' });
    expect(result.entities[0]?.titleField).toBe('summary');
    expect(result.layouts[0]?.tabs?.[0]?.widgets[0]?.field).toBe('name');
    expect(bundle.entities[0]?.titleField).toBe('name');
  });
});
