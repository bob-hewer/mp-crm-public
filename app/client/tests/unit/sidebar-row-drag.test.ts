import { expect, it, vi } from 'vitest';
import { useSidebarRowDrag } from '@core/shell/use-sidebar-row-drag';

it('uses whole-row drops for nesting, sibling reorder and return to the root', () => {
  let enabled = true;
  const group = { id: 'group', kind: 'folder', parentId: '' };
  const leaf = { id: 'leaf', kind: 'object', parentId: '' };
  const child = { id: 'child', kind: 'object', parentId: 'group' };
  const drag = useSidebarRowDrag<typeof group>({
    writable: () => enabled,
    isGroup: (row) => row.kind === 'folder',
    parent: (row) => row.parentId,
  });
  const event = {
    dataTransfer: { setData: vi.fn() },
    preventDefault: vi.fn(),
  } as unknown as DragEvent;
  drag.startDrag(event, leaf);
  drag.allowDrop(event, group);
  expect(event.preventDefault).toHaveBeenCalled();
  expect(drag.targetId.value).toBe(group.id);
  expect(drag.finishDrop(group)?.target).toEqual({ parentId: group.id, before: undefined });
  drag.startDrag(event, leaf);
  expect(drag.finishDrop(child)?.target).toEqual({ parentId: group.id, before: child.id });
  drag.startDrag(event, child);
  expect(drag.finishDrop()?.target).toEqual({ parentId: '', before: undefined });
  drag.startDrag(event, group);
  expect(drag.finishDrop(child)).toBeUndefined();
  drag.startDrag(event, leaf);
  enabled = false;
  expect(drag.finishDrop(group)).toBeUndefined();
  expect(drag.targetId.value).toBeUndefined();
});
