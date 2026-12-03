import type { RouteLocationRaw } from 'vue-router';
import type { NavigationEntry } from '@core/resources/contracts';
import { recordsRoute } from '@core/routing/routes';

export interface MenuItem {
  id: string;
  label: string;
  objectKey?: string;
  to?: RouteLocationRaw;
  href?: string;
  icon: string;
  color?: string;
}

export interface MenuGroup {
  id: string;
  label: string;
  items: MenuItem[];
  kind: 'folder' | 'section' | 'implicit';
  icon?: string;
  color?: string;
}

export function safeNavigationTarget(value: string): string | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    return undefined;
  }
  if (/[\u0000-\u0020\\]/.test(decoded) || decoded.startsWith('//')) return undefined;
  if (/^\/(?!\/)/.test(value)) return value;
  try {
    const url = new URL(value);
    return ['http:', 'https:', 'mailto:', 'tel:'].includes(url.protocol) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function buildMenu(entries: readonly NavigationEntry[], includeEmpty = false): MenuGroup[] {
  const children = new Map<string, NavigationEntry[]>();
  for (const entry of entries) {
    if (!entry.parentId) continue;
    const siblings = children.get(entry.parentId) ?? [];
    siblings.push(entry);
    children.set(entry.parentId, siblings);
  }

  function leaf(entry: NavigationEntry): MenuItem | undefined {
    const item: MenuItem = {
      id: entry.id ?? entry.objectKey ?? entry.label,
      label: entry.label,
      icon: entry.icon ?? 'object',
      ...(entry.color ? { color: entry.color } : {}),
    };
    if (entry.objectKey)
      return { ...item, objectKey: entry.objectKey, to: recordsRoute(entry.objectKey) };
    const target = entry.target && safeNavigationTarget(entry.target);
    if (target)
      return /^\/(?!\/)/.test(target) ? { ...item, to: target } : { ...item, href: target };
  }

  const groups: MenuGroup[] = [];
  const defaults = new Map<string, MenuGroup>();
  function append(entry: NavigationEntry) {
    const id = entry.id ?? entry.label;
    if (entry.kind === 'section') {
      const descendants = children.get(id) ?? [];
      groups.push({ id, kind: 'section', label: entry.label, items: [] });
      // Previously published sections could own folders, links and objects.
      for (const child of descendants) if (child.kind !== 'section') append(child);
      return;
    }
    if (entry.kind === 'folder') {
      const items = (children.get(id) ?? []).map(leaf).filter((item): item is MenuItem => !!item);
      if (includeEmpty || items.length)
        groups.push({
          id,
          kind: 'folder',
          label: entry.label,
          icon: entry.icon ?? 'folder',
          color: entry.color,
          items,
        });
      return;
    }
    const item = leaf(entry);
    if (!item) return;
    if (!entry.id) {
      const label = entry.folder ?? '';
      let group = defaults.get(label);
      if (!group) {
        group = { id: label, kind: 'implicit', label, items: [] };
        defaults.set(label, group);
        groups.push(group);
      }
      group.items.push(item);
    } else groups.push({ id: 'root:' + entry.id, kind: 'implicit', label: '', items: [item] });
  }
  for (const entry of entries) if (!entry.parentId) append(entry);
  return groups;
}
