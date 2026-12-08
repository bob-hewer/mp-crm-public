import { expect, it } from 'vitest';
import { sidebarRowDrop } from '@core/shell/use-sidebar-row-drag';

it('uses whole-row drops for nesting, sibling reorder and return to the root', () => {
  let enabled = true;
  const group = { id: 'group', kind: 'folder', parentId: '' };
  const leaf = { id: 'leaf', kind: 'object', parentId: '' };
  const child = { id: 'child', kind: 'object', parentId: 'group' };
  const rules = {
    writable: () => enabled,
    isGroup: (row: typeof group) => row.kind === 'folder',
    parent: (row: typeof group) => row.parentId,
  };
  expect(sidebarRowDrop(rules, leaf, group)).toEqual({ parentId: group.id, before: undefined });
  expect(sidebarRowDrop(rules, leaf, child)).toEqual({ parentId: group.id, before: child.id });
  expect(sidebarRowDrop(rules, child)).toEqual({ parentId: '', before: undefined });
  expect(sidebarRowDrop(rules, group, child)).toBeUndefined();
  expect(sidebarRowDrop(rules, child, child)).toBeUndefined();
  enabled = false;
  expect(sidebarRowDrop(rules, leaf, group)).toBeUndefined();
});
