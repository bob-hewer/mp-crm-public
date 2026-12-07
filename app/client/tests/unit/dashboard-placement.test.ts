import { describe, expect, it, vi } from 'vitest';
import { GridStackEngine } from 'gridstack/dist/gridstack-engine.js';
import { placeDashboardWidget } from '@core/analytics/dashboard-placement';
import type { LayoutWidget } from '@core/layouts/widget-contracts';
import { placeWidget } from '@core/layouts/widget-authoring';

function widget(id: string, x: number, y: number, width: number, height: number): LayoutWidget {
  return {
    id,
    kind: 'analytics',
    title: id,
    x,
    y,
    width,
    height,
    analytics: { objectKey: 'WorkItem', type: 'metric', aggregate: 'count' },
  };
}

describe('dashboard widget placement', () => {
  it('uses the engine swap when both widgets fit each other’s current slots', () => {
    const first = widget('first', 0, 0, 6, 1);
    const second = widget('second', 6, 0, 6, 1);
    const swap = vi.spyOn(GridStackEngine.prototype, 'swap');
    try {
      expect(placeDashboardWidget([first, second], { ...first, x: 6 })).toEqual([
        { ...first, x: 6 },
        { ...second, x: 0 },
      ]);
      expect(swap).toHaveBeenCalledOnce();
    } finally {
      swap.mockRestore();
    }
  });

  it.each([
    {
      name: 'swaps different sizes into the vacated position',
      widgets: [widget('a', 0, 0, 4, 0.5), widget('b', 4, 0, 4, 1.5)],
      position: { x: 4, y: 0 },
    },
    {
      name: 'keeps the first swap and displaces the remaining overlap',
      widgets: [widget('a', 0, 0, 4, 1), widget('b', 4, 0, 4, 1), widget('c', 8, 0, 4, 1)],
      position: { x: 6, y: 0.5 },
    },
    {
      name: 'uses a free half-unit without filling a gap',
      widgets: [widget('a', 0, 0, 6, 1), widget('b', 6, 2, 6, 1)],
      position: { x: 0, y: 1.5 },
    },
    {
      name: 'resizes to half units and retains the gap below unchanged widgets',
      widgets: [widget('a', 0, 0, 12, 1), widget('b', 0, 1, 12, 1), widget('c', 0, 4, 12, 1)],
      position: { height: 2.5 },
      resizing: true,
    },
    {
      name: 'stacks multiple affected widgets without shifting a bystander',
      widgets: [
        widget('a', 0, 0, 6, 1),
        widget('b', 0, 1, 6, 1),
        widget('c', 0, 2, 6, 1),
        widget('d', 0, 4, 6, 1),
      ],
      position: { height: 2.5 },
      resizing: true,
    },
  ])('$name', ({ widgets, position, resizing }) => {
    const initial = structuredClone(widgets);
    const moved = { ...widgets[0]!, ...position };
    expect(placeDashboardWidget(widgets, moved, resizing)).toEqual(
      placeWidget(widgets, moved, resizing),
    );
    expect(widgets).toEqual(initial);
  });

  it('rejects moves which would overflow the saved coordinate range', () => {
    const first = widget('first', 0, 9999, 6, 1);
    const second = widget('second', 6, 9999, 6, 1);
    expect(placeDashboardWidget([first, second], { ...first, width: 7 }, true)).toBeUndefined();
  });
});
