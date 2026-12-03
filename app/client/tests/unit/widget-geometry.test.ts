import { describe, expect, it } from 'vitest';
import {
  groupCapacity,
  snapWidgetHeight,
  stepWidgetHeight,
  widgetSizes,
  widgetHeight,
  WIDGET_GAP,
} from '@core/layouts/widget-geometry';
import { widgetStyle } from '@core/layouts/widget-layout';
import { layoutSchema } from '@core/layouts/contracts';
import { placeWidget } from '@core/layouts/widget-authoring';

describe('library-owned controls and widget geometry', () => {
  it.each([
    [0.5, 46],
    [1, 100],
    [1.5, 154],
    [2, 208],
    [2.5, 262],
    [3, 316],
    [3.5, 370],
    [4, 424],
  ])('%sU occupies exactly %spx', (units, pixels) => {
    expect(widgetHeight(units)).toBe(pixels);
  });
  it.each([
    [0.5, 0.5, 1],
    [1, 1, 2],
    [2, 1, 3],
    [3, 1, 4],
  ])('stacking %sU and %sU fills %sU', (first, second, total) => {
    expect(widgetHeight(first) + WIDGET_GAP + widgetHeight(second)).toBe(widgetHeight(total));
  });
  it.each([
    [1, 1],
    [2, 4],
    [3, 7],
    [4, 10],
  ])('%sU fits exactly %s inline rows plus title/footer', (units, rows) => {
    expect(groupCapacity(units)).toBe(rows);
    expect(8 + 20 + 8 + rows * 32 + (rows - 1) * 4 + 4 + 24 + 4).toBe(widgetHeight(units));
  });
  it('snaps resize to whole units, preserves half-unit inline fields and bounds the size', () => {
    expect([0.6, 1.4, 1.8, 3.5, 8].map((value) => snapWidgetHeight(value))).toEqual([
      1, 1, 2, 4, 4,
    ]);
    expect(snapWidgetHeight(0.6, true)).toBe(0.5);
    expect(snapWidgetHeight(2, true)).toBe(2);
  });
  it('snaps and steps analytics through half units while other widgets retain their sizes', () => {
    expect(
      [0.1, 0.74, 1.24, 1.26, 1.75, 3.5, 8].map((value) => snapWidgetHeight(value, false, true)),
    ).toEqual([0.5, 0.5, 1, 1.5, 2, 3.5, 4]);
    expect(stepWidgetHeight(1, 1, false, true)).toBe(1.5);
    expect(stepWidgetHeight(1.5, -1, false, true)).toBe(1);
    expect(stepWidgetHeight(0.5, -1, false, true)).toBe(0.5);
    expect(stepWidgetHeight(4, 1, false, true)).toBe(4);
    const geometry = { id: 'metric', x: 0, y: 0.5, width: 6, height: 1.5 };
    expect(
      widgetSizes({
        ...geometry,
        kind: 'analytics',
        analytics: { type: 'metric', objectKey: 'Test', aggregate: 'count' },
      }),
    ).toEqual([0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4]);
    expect(widgetSizes({ ...geometry, kind: 'field', field: 'name', height: 0.5 })).toEqual([
      0.5, 1, 2, 3, 4,
    ]);
    expect(widgetSizes({ ...geometry, kind: 'actions', height: 1 })).toEqual([1, 2, 3, 4]);
    expect(
      widgetStyle({
        ...geometry,
        kind: 'analytics',
        analytics: { type: 'metric', objectKey: 'Test' },
      }),
    ).toEqual({ gridColumn: '1 / span 6', gridRow: '2 / span 3' });
  });
  it('places half units on real CSS grid cells and moves collisions without resizing neighbours', () => {
    const field = {
      id: 'field',
      kind: 'field' as const,
      field: 'name',
      x: 0,
      y: 0.5,
      width: 6,
      height: 0.5,
    };
    expect(widgetStyle(field)).toEqual({ gridColumn: '1 / span 6', gridRow: '2 / span 1' });
    const other = { ...field, id: 'other', field: 'other', y: 1, height: 2 };
    const moved = placeWidget([field, other], { ...field, height: 3 }, true)!;
    expect(moved.find((item) => item.id === other.id)?.height).toBe(2);
    expect(
      layoutSchema.safeParse({
        formatVersion: 4,
        entity: 'Test',
        kind: 'detail',
        left: [],
        tabs: [{ id: 'tab', widgets: moved }],
        startTab: 'tab',
      }).success,
    ).toBe(true);
  });
});
