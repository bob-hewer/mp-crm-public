// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { effectScope } from 'vue';
import { createTaskDragState } from '@core/records/task-drag';

function setup(nested = false) {
  vi.useFakeTimers();
  const scope = effectScope();
  const drag = scope.run(createTaskDragState)!;
  document.body.innerHTML = `<ul data-task-tree-rows>
    <li data-task-drop="a" data-task-drop-kind="row"><button>Title</button><span>Tags</span></li>
    <li data-hierarchy-children="a">Children</li>
    <li data-task-drop="b" data-task-drop-kind="row" data-task-rank="true" data-task-parent="true">B</li>
    <li data-hierarchy-children="b">B children</li>
  </ul><aside data-task-drop="list2" data-task-drop-kind="list"></aside>`;
  const [source, children, anchor, descendants] = Array.from(document.querySelectorAll('li'));
  let hit: Element | null = anchor!;
  vi.spyOn(document, 'elementFromPoint').mockImplementation(() => hit);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, 0, 200, 90),
  );
  const pointer = (kind: string, y: number) =>
    new PointerEvent(kind, {
      bubbles: true,
      isPrimary: true,
      pointerId: 1,
      pointerType: 'mouse',
      clientY: y,
    });
  source!.addEventListener('pointerdown', (event) =>
    drag.start(event, {
      record: {
        id: 'a',
        objectKey: 'Task',
        version: 1,
        values: {},
        createdAt: '',
        updatedAt: '',
        deletedAt: null,
        createdBy: null,
        updatedBy: null,
      },
      treeParent: nested
        ? {
            id: 'parent',
            objectKey: 'Task',
            version: 1,
            values: {},
            createdAt: '',
            updatedAt: '',
            deletedAt: null,
            createdBy: null,
            updatedBy: null,
          }
        : undefined,
      modelRevision: '1',
    }),
  );
  source!.dispatchEvent(pointer('pointerdown', 0));
  return {
    drag,
    source: source!,
    children: children!,
    anchor: anchor!,
    descendants: descendants!,
    move: (y: number) => document.body.dispatchEvent(pointer('pointermove', y)),
    end: (y: number) => document.body.dispatchEvent(pointer('pointerup', y)),
    hit: (element: Element) => {
      hit = element;
    },
    close: () => scope.stop(),
  };
}

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it('moves the measured slot around complete branches and commits nesting after continuous dwell', () => {
  const s = setup();
  try {
    s.move(12);
    expect(document.querySelector('.drag-ghost')?.textContent).toBe('TitleTags');
    expect(s.children.style.display).toBe('none');
    const slot = s.anchor.previousElementSibling as HTMLElement;
    expect(slot.style.height).toBe('90px');
    s.move(78);
    expect(s.descendants.nextElementSibling).toBe(slot);
    expect(slot.childNodes).toHaveLength(0);
    expect(slot.style.opacity).toBe('1');
    vi.advanceTimersByTime(499);
    expect(s.drag.target.value).toMatchObject({ placement: 'after' });
    s.move(15);
    expect(s.drag.target.value).toMatchObject({ placement: 'before' });
    vi.advanceTimersByTime(1);
    expect(slot.isConnected).toBe(true);
    expect(slot.style.opacity).toBe('0');
    expect(s.drag.target.value).toMatchObject({ placement: 'inside' });
    s.end(15);
    expect(s.drag.dropped.value?.target).toEqual({
      kind: 'row',
      id: 'b',
      placement: 'inside',
    });
    expect(s.source.style.display).toBe('');
    expect(s.children.style.display).toBe('');
  } finally {
    s.close();
  }
});

it('cancels dwell when crossing the slot and preserves external list drops', () => {
  const s = setup();
  try {
    s.move(12);
    const slot = s.anchor.previousElementSibling!;
    s.move(20);
    vi.advanceTimersByTime(300);
    s.hit(slot);
    s.move(23);
    expect((slot as HTMLElement).style.opacity).toBe('1');
    vi.advanceTimersByTime(500);
    expect(s.drag.target.value).toMatchObject({ placement: 'before' });
    s.hit(document.querySelector('aside')!);
    s.move(40);
    s.end(40);
    expect(s.drag.dropped.value?.target).toEqual({ kind: 'list', id: 'list2' });
  } finally {
    s.close();
  }
});

it('restores the source and cancels pending nesting when the gesture is aborted', () => {
  const s = setup();
  try {
    s.move(45);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    vi.advanceTimersByTime(1000);
    expect(document.querySelector('.drag-ghost')).toBeNull();
    expect(s.drag.target.value).toBeUndefined();
    expect(s.drag.dropped.value).toBeUndefined();
    expect(s.children.style.display).toBe('');
    expect(s.source.parentNode?.childNodes).toContain(s.source);
  } finally {
    s.close();
  }
});

it('keeps the gap until the pointer crosses the displaced row midpoint', () => {
  const s = setup();
  try {
    s.move(12);
    const slot = s.anchor.previousElementSibling!;
    vi.spyOn(s.anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 60, 200, 60));
    s.hit(s.anchor.parentElement!);
    s.move(59);
    expect(s.anchor.previousElementSibling).toBe(slot);
    s.hit(s.anchor);
    s.move(89);
    expect(s.anchor.previousElementSibling).toBe(slot);
    s.move(91);
    expect(s.descendants.nextElementSibling).toBe(slot);
    vi.spyOn(s.anchor, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 200, 60));
    s.move(31);
    expect(s.descendants.nextElementSibling).toBe(slot);
    s.move(29);
    expect(s.anchor.previousElementSibling).toBe(slot);
  } finally {
    s.close();
  }
});
it('keeps the sorting preview over a row that does not accept children', () => {
  const s = setup();
  try {
    s.anchor.dataset['taskParent'] = 'false';
    s.move(12);
    vi.advanceTimersByTime(700);
    expect(s.drag.target.value).toMatchObject({ placement: 'before' });
    expect((s.anchor.previousElementSibling as HTMLElement).style.opacity).toBe('1');
    s.end(12);
    expect(s.drag.dropped.value?.target).toMatchObject({ placement: 'before' });
  } finally {
    s.close();
  }
});

it('nests immediately in a CRM row center and keeps sibling edge gaps sortable', () => {
  const s = setup();
  try {
    s.anchor.dataset['crmTree'] = 'true';
    s.move(45);
    expect(s.drag.target.value).toMatchObject({ placement: 'inside' });
    const slot = document.querySelector<HTMLElement>('.hierarchical-drop-slot')!;
    expect(slot.style.opacity).toBe('0');
    s.move(86);
    expect(s.drag.target.value).toMatchObject({ placement: 'after' });
    vi.advanceTimersByTime(600);
    expect(slot.style.opacity).toBe('1');
    expect(s.descendants.nextElementSibling).toBe(slot);
    s.move(8);
    expect(s.drag.target.value).toMatchObject({ placement: 'before' });
  } finally {
    s.close();
  }
});

it('requires uninterrupted CRM root dwell and forbids sorting across parents', () => {
  const s = setup(true);
  try {
    s.anchor.dataset['crmTree'] = 'true';
    s.move(8);
    expect(s.drag.target.value).toMatchObject({ placement: 'inside' });
    const root = document.querySelector('aside')!;
    root.dataset['taskDropKind'] = 'root';
    root.dataset['crmTree'] = 'true';
    s.hit(root);
    s.move(86);
    vi.advanceTimersByTime(499);
    expect(s.drag.target.value).toBeUndefined();
    s.hit(s.anchor);
    s.move(45);
    s.hit(root);
    s.move(86);
    vi.advanceTimersByTime(499);
    expect(s.drag.target.value).toBeUndefined();
    vi.advanceTimersByTime(1);
    expect(s.drag.target.value).toMatchObject({ kind: 'root' });
  } finally {
    s.close();
  }
});

it('keeps the active task drag when a second pointer is canceled', () => {
  const s = setup();
  try {
    s.move(12);
    document.body.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 2 }));
    expect(s.drag.dragging.value).toBe('a');
    s.hit(document.querySelector('aside')!);
    s.move(40);
    s.end(40);
    expect(s.drag.dropped.value?.target).toEqual({ kind: 'list', id: 'list2' });
  } finally {
    s.close();
  }
});
