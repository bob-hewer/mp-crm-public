import { expect, it } from 'vitest';
import { relationPanelPosition } from '@core/relations/relation-panel-position';

it('expands from the available corner and stays within the viewport', () => {
  const viewport = { width: 1200, height: 800 };
  for (const [left, top, origin] of [
    [100, 100, 'left top'],
    [900, 100, 'right top'],
    [100, 700, 'left bottom'],
    [900, 700, 'right bottom'],
  ] as const) {
    const position = relationPanelPosition(
      { left, top, right: left + 200, bottom: top + 50, width: 200, height: 50 },
      viewport,
    );
    expect(position.transformOrigin).toBe(origin);
    expect(parseFloat(position.left)).toBeGreaterThanOrEqual(12);
    expect(parseFloat(position.left) + parseFloat(position.width)).toBeLessThanOrEqual(1188);
    expect(
      position.top === 'auto' ? parseFloat(position.bottom) : parseFloat(position.top),
    ).toBeGreaterThanOrEqual(12);
  }
  const narrow = relationPanelPosition(
    { left: 0, right: 300, top: 100, bottom: 150, width: 300, height: 50 },
    { width: 320, height: 600 },
  );
  expect(narrow.width).toBe('296px');
  expect(narrow.left).toBe('12px');
});
