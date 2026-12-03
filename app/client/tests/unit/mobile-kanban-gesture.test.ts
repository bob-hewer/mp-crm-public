import { describe, expect, it } from 'vitest';
import { mobileKanbanTarget } from '@core/presentation/kanban/mobile-kanban-gesture';

describe('mobile kanban snap gesture', () => {
  it('only switches on more than half of a column and never skips a column', () => {
    expect(mobileKanbanTarget(2, -160, 320, 5)).toBe(2);
    expect(mobileKanbanTarget(2, -159, 320, 5)).toBe(2);
    expect(mobileKanbanTarget(2, -161, 320, 5)).toBe(3);
    expect(mobileKanbanTarget(2, 161, 320, 5)).toBe(1);
    expect(mobileKanbanTarget(2, -2000, 320, 5)).toBe(3);
  });
  it('stops at the first and last column', () => {
    expect(mobileKanbanTarget(0, 240, 320, 5)).toBe(0);
    expect(mobileKanbanTarget(4, -240, 320, 5)).toBe(4);
    expect(mobileKanbanTarget(0, -240, 320, 1)).toBe(0);
  });
});
