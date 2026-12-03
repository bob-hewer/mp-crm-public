import { describe, expect, it } from 'vitest';
import { placeWidget, moveField, moveWidget } from '@core/layouts/widget-authoring';
import { layoutSchema, type LayoutDocument } from '@core/layouts/contracts';
import type { LayoutWidget } from '@core/layouts/widget-contracts';

const a: LayoutWidget = { id: 'a', kind: 'field', field: 'one', x: 0, y: 0, width: 6, height: 2 };
const b: LayoutWidget = { id: 'b', kind: 'field', field: 'two', x: 6, y: 0, width: 6, height: 2 };
describe('explicit widget placement', () => {
  it('moves a whole group between center, left and another tab, keeping identities and sizes', () => {
    const group: LayoutWidget = {
      id: 'group',
      kind: 'group',
      x: 2,
      y: 3,
      width: 6,
      height: 4,
      children: [a],
    };
    const layout: LayoutDocument = {
      formatVersion: 4,
      entity: 'WorkItem',
      kind: 'detail',
      main: { id: 'main-fixed', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [] },
      leftWidgets: [],
      startTab: 'center',
      tabs: [
        { id: 'center', widgets: [group, b] },
        { id: 'other', widgets: [] },
      ],
    };
    const left = moveWidget(layout, 'group', 'left', { x: 0, y: 0 })!;
    expect(left.leftWidgets?.[0]?.width).toBe(6);
    expect(left.tabs?.[0]?.widgets.map((item) => item.id)).toEqual(['b']);
    const other = moveWidget(left, 'group', 'other', { x: 4, y: 7 })!;
    expect(other.leftWidgets).toEqual([]);
    expect(other.tabs?.[1]?.widgets[0]).toEqual({ ...group, x: 4, y: 7 });
    expect(moveWidget(other, 'main-fixed', 'left', { x: 0, y: 0 })).toBeUndefined();
    expect(layout.tabs?.[0]?.widgets[0]).toEqual(group);
  });
  it('swaps occupied widgets without changing their size', () => {
    const result = placeWidget([a, b], { ...a, x: 6 });
    expect(result?.map((item) => [item.id, item.x, item.y, item.width, item.height])).toEqual([
      ['a', 6, 0, 6, 2],
      ['b', 0, 0, 6, 2],
    ]);
    expect(a.x).toBe(0);
  });
  it('shows valid displacement when unequal sizes prevent a direct swap', () => {
    const result = placeWidget(
      [a, { ...b, width: 6, height: 4 }],
      { ...a, x: 6, height: 3 },
      true,
    )!;
    expect(result[1]?.y).toBe(3);
    expect(result[1]?.height).toBe(4);
    expect(placeWidget([a, b], { ...a, x: 11 })).toBeUndefined();
  });
  it('moves a field into an empty group and back, preserving its ID and rejecting duplicates', () => {
    const layout: LayoutDocument = {
      formatVersion: 4,
      entity: 'WorkItem',
      kind: 'detail',
      main: { id: 'main-fixed', kind: 'group', x: 0, y: 0, width: 12, height: 1, children: [a] },
      leftWidgets: [],
      startTab: 'center',
      tabs: [
        {
          id: 'center',
          widgets: [{ id: 'group', kind: 'group', x: 0, y: 0, width: 6, height: 4, children: [b] }],
        },
      ],
    };
    const moved = moveField(layout, 'a', 'group', 'b')!;
    expect(moved.main?.children).toEqual([]);
    expect(moved.tabs?.[0]?.widgets[0]?.children?.map((item) => item.id)).toEqual(['a', 'b']);
    expect(layoutSchema.safeParse(moved).success).toBe(true);
    const back = moveField(moved, 'a', 'main-fixed')!;
    expect(back.main?.children?.[0]?.id).toBe('a');
    expect(layoutSchema.safeParse(back).success).toBe(true);
  });
});
