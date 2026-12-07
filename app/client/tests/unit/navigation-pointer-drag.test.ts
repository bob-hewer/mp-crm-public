// @vitest-environment happy-dom
import { effectScope } from 'vue';
import { afterEach, expect, it, vi } from 'vitest';
import { useNavigationPointerDrag } from '@core/shell/use-navigation-pointer-drag';
import type { NavigationAuthoringEntry } from '@core/shell/navigation-authoring';
import { createHierarchicalDrop } from '@core/ui/hierarchical-drop';

const entries: NavigationAuthoringEntry[] = [
  { id: 'leaf', kind: 'link', label: 'Leaf', parentId: null },
  { id: 'one', kind: 'folder', label: 'First', parentId: null },
  { id: 'two', kind: 'folder', label: 'Second', parentId: null },
  { id: 'line', kind: 'section', label: 'Section', parentId: null },
  { id: 'child', kind: 'link', label: 'Child', parentId: 'one' },
];
afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});
async function setup(id = 'leaf') {
  vi.useFakeTimers();
  const scope = effectScope();
  const commit = vi.fn();
  const drag = scope.run(() =>
    useNavigationPointerDrag(
      () => entries,
      () => true,
      commit,
    ),
  )!;
  document.body.innerHTML = `<nav><div data-navigation-groups>
    <div data-navigation-children><div data-navigation-row="leaf">Leaf</div></div>
    <div data-navigation-group="one"><div data-navigation-row="one">First</div><div data-navigation-children><div data-navigation-row="child">Child</div></div></div>
    <div data-navigation-group="two"><div data-navigation-row="two">Second</div></div>
    <div data-navigation-group="line"><div data-navigation-row="line">Section</div></div>
  </div></nav>`;
  const row = (key: string) =>
    document.querySelector<HTMLElement>(`[data-navigation-row="${key}"]`)!;
  let hit: Element = row(id);
  vi.spyOn(document, 'elementFromPoint').mockImplementation(() => hit);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 160, 32),
  );
  const pointer = (kind: string, y: number) =>
    new PointerEvent(kind, {
      isPrimary: true,
      pointerId: 1,
      pointerType: 'mouse',
      bubbles: true,
      cancelable: true,
      clientY: y,
    });
  drag.bindPointer(id, row(id));
  await Promise.resolve();
  row(id).dispatchEvent(pointer('pointerdown', 0));
  return {
    drag,
    commit,
    row,
    scope,
    move(el: Element, y: number) {
      hit = el;
      document.body.dispatchEvent(pointer('pointermove', y));
    },
    end(y: number) {
      document.body.dispatchEvent(pointer('pointerup', y));
    },
  };
}
it('holds the measured insertion slot over gaps and restarts nesting delay for each hovered folder', async () => {
  const s = await setup();
  try {
    s.move(s.row('one'), 6);
    const block = s.row('one').parentElement!;
    const slot = block.previousElementSibling as HTMLElement;
    expect(slot.className).toBe('hierarchical-drop-slot');
    expect(slot.style.height).toBe('32px');
    s.move(slot, 7);
    vi.advanceTimersByTime(550);
    expect(s.drag.position.value).toBe('before');
    s.move(s.row('one'), 24);
    expect(block.nextElementSibling).toBe(slot);
    vi.advanceTimersByTime(499);
    s.move(s.row('two'), 24);
    vi.advanceTimersByTime(499);
    expect(s.drag.position.value).toBe('after');
    vi.advanceTimersByTime(1);
    expect(s.drag.position.value).toBe('inside');
    s.end(24);
    expect(s.commit).toHaveBeenCalledWith('leaf', { parentId: 'two', before: undefined });
    s.end(24);
    expect(s.commit).toHaveBeenCalledTimes(1);
    expect(slot.isConnected).toBe(false);
  } finally {
    s.scope.stop();
  }
});
it('sorts around separators and forbids dragging a section into a folder or beside its children', async () => {
  const s = await setup('line');
  try {
    s.move(s.row('one'), 8);
    vi.advanceTimersByTime(600);
    expect(s.drag.position.value).toBe('before');
    s.move(s.row('child'), 12);
    expect(s.drag.position.value).toBeUndefined();
    s.end(12);
    expect(s.commit).not.toHaveBeenCalled();
  } finally {
    s.scope.stop();
  }
});
it('honours a caller-specific dwell independently from the task-tree default', () => {
  vi.useFakeTimers();
  const source = document.createElement('div'),
    anchor = document.createElement('div');
  document.body.append(source, anchor);
  const placement = vi.fn();
  const drop = createHierarchicalDrop(source, 24, placement, undefined, 170);
  drop.hover(anchor, 10, false, true);
  vi.advanceTimersByTime(169);
  expect(placement).not.toHaveBeenCalledWith(anchor, 'inside');
  vi.advanceTimersByTime(1);
  expect(placement).toHaveBeenLastCalledWith(anchor, 'inside');
  drop.dispose();
});
