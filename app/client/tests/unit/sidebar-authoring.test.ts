import { describe, expect, it } from 'vitest';
import { defaultMenuEntries } from '@core/shell/sidebar-default-menu';
import {
  appendMenuObject,
  navigationDrop,
  type NavigationAuthoringEntry,
} from '@core/shell/navigation-authoring';
import { buildMenu } from '@core/shell/navigation';

describe('inline sidebar authoring', () => {
  it('keeps empty containers selectable while editing and preserves interleaved root order', () => {
    const entries = [
      { id: 'one', kind: 'object', objectKey: 'First', label: 'First' },
      { id: 'empty', kind: 'section', label: 'Empty' },
      { id: 'folder', kind: 'folder', label: 'Folder' },
      { id: 'child', kind: 'object', parentId: 'folder', objectKey: 'Nested', label: 'Nested' },
      { id: 'two', kind: 'object', objectKey: 'Last', label: 'Last' },
    ] as const;
    expect(buildMenu(entries, true).map((g) => g.id)).toEqual([
      'root:one',
      'empty',
      'folder',
      'root:two',
    ]);
    expect(buildMenu(entries).map((g) => g.id)).toEqual([
      'root:one',
      'empty',
      'folder',
      'root:two',
    ]);
    expect(buildMenu(entries)[2]?.items[0]?.objectKey).toBe('Nested');
  });
  it('starts the first edit with the actual default sections and visible objects', () => {
    const entries = defaultMenuEntries([
      { objectKey: 'Contact', label: 'Contact', folder: 'Sales' },
      { objectKey: 'Company', label: 'Company', folder: 'Sales' },
      { objectKey: 'Project', label: 'Project' },
    ]);
    expect(entries).toHaveLength(4);
    expect(entries[0]).toMatchObject({ kind: 'section', label: 'Sales', parentId: null });
    expect(entries.slice(1).map((entry) => entry.parentId)).toEqual([null, null, null]);
  });
});

it('keeps donor defaults visible in the same order when first materialized', () => {
  const source = [
    { objectKey: 'Contact', label: 'Contacts', folder: 'CRM' },
    { objectKey: 'Project', label: 'Projects' },
    { objectKey: 'Order', label: 'Orders', folder: 'CRM' },
  ];
  const visible = (groups: ReturnType<typeof buildMenu>) =>
    groups.flatMap((group) => [
      ...(group.label ? [group.label] : []),
      ...group.items.map((item) => item.label),
    ]);
  const published = buildMenu(source);
  const editing = defaultMenuEntries(source);
  expect(visible(published)).toEqual(['CRM', 'Contacts', 'Orders', 'Projects']);
  expect(visible(buildMenu(editing, true))).toEqual(visible(published));
  expect(editing.every((item) => item.parentId === null)).toBe(true);
});

it('adds an object at its requested destination and rejects a removed group', () => {
  const rows = [{ id: 'folder', kind: 'folder', label: 'Sales', parentId: null }] as const;
  expect(appendMenuObject(rows, 'Contact', 'Contacts', 'folder')[1]).toMatchObject({
    kind: 'object',
    objectKey: 'Contact',
    parentId: 'folder',
  });
  expect(appendMenuObject([], 'Contact', 'Contacts', null)[0]?.parentId).toBeNull();
  expect(() => appendMenuObject([], 'Contact', 'Contacts', 'folder')).toThrow();
});

it('orders sections and folders at the root and nests only links and objects in folders', () => {
  const section: NavigationAuthoringEntry = {
    id: 's',
    kind: 'section',
    label: 'Section',
    parentId: null,
  };
  const folder: NavigationAuthoringEntry = {
    id: 'f',
    kind: 'folder',
    label: 'Folder',
    parentId: null,
  };
  const link: NavigationAuthoringEntry = {
    id: 'a',
    kind: 'link',
    label: 'A',
    target: '/a',
    parentId: null,
  };
  const nested: NavigationAuthoringEntry = { ...link, id: 'b', parentId: 'f' };
  const after: NavigationAuthoringEntry = { ...link, id: 'c' };
  const rows = [nested, section, link, folder, after];
  expect(buildMenu(rows).map((g) => [g.id, g.items.map((i) => i.id)])).toEqual([
    ['s', []],
    ['root:a', ['a']],
    ['f', ['b']],
    ['root:c', ['c']],
  ]);
  expect(navigationDrop(rows, folder, section, 'inside')).toBeUndefined();
  expect(navigationDrop(rows, link, section, 'inside')).toBeUndefined();
  expect(navigationDrop(rows, link, nested, 'inside')).toBeUndefined();
  expect(navigationDrop(rows, section, folder, 'inside')).toBeUndefined();
  expect(navigationDrop(rows, folder, nested, 'before')).toBeUndefined();
  expect(navigationDrop(rows, link, folder, 'inside')).toEqual({
    parentId: 'f',
    before: undefined,
  });
  expect(navigationDrop(rows, folder, link, 'after')).toEqual({ parentId: '', before: 'c' });
  expect(navigationDrop(rows, nested, undefined, 'inside')).toEqual({
    parentId: '',
    before: undefined,
  });
});
it('lifts a legacy folder out of a section and leaves both root separators intact', () => {
  const rows: NavigationAuthoringEntry[] = [
    { id: 'section', kind: 'section', label: 'CRM', parentId: null },
    { id: 'folder', kind: 'folder', label: 'New folder', parentId: 'section' },
    { id: 'empty', kind: 'section', label: 'New section', parentId: null },
  ];
  expect(buildMenu(rows, true).map(({ id, kind, items }) => [id, kind, items.length])).toEqual([
    ['section', 'section', 0],
    ['folder', 'folder', 0],
    ['empty', 'section', 0],
  ]);
});
