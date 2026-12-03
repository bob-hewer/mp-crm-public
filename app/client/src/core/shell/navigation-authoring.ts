import { translateUi } from '@core/i18n/ui-text';
import type { Ref } from 'vue';

export type NavigationAuthoringKind = 'folder' | 'section' | 'object' | 'link';

export interface NavigationAuthoringEntry {
  id: string;
  kind: NavigationAuthoringKind;
  label: string;
  parentId: string | null;
  objectKey?: string;
  target?: string;
  icon?: string;
  color?: string;
}

export interface NavigationAuthoringSource {
  entries: NavigationAuthoringEntry[] | null;
  entityKeys: string[];
}

export interface NavigationAuthoringPort {
  readonly preview?: Readonly<Ref<NavigationAuthoringSource | undefined>>;
  load(signal?: AbortSignal): Promise<NavigationAuthoringSource>;
  save(entries: NavigationAuthoringEntry[] | null): Promise<void>;
}

export function appendMenuObject(
  entries: readonly NavigationAuthoringEntry[],
  objectKey: string,
  label: string,
  parentId: string | null,
): NavigationAuthoringEntry[] {
  if (
    parentId &&
    !entries.some((entry) => entry.id === parentId && acceptsNavigationChild(entry.kind, 'object'))
  )
    throw new Error(translateUi('shellThisFolderNoLongerExists'));
  return [...entries, { id: crypto.randomUUID(), kind: 'object', objectKey, label, parentId }];
}

export function acceptsNavigationChild(
  parent: NavigationAuthoringKind,
  child: NavigationAuthoringKind,
) {
  return parent === 'folder' && (child === 'object' || child === 'link');
}

export function navigationDrop(
  entries: readonly NavigationAuthoringEntry[],
  source: NavigationAuthoringEntry,
  over: NavigationAuthoringEntry | undefined,
  position: 'before' | 'inside' | 'after',
) {
  if (!over) return { parentId: '', before: undefined };
  if (over.id === source.id) return;
  if (position === 'inside') {
    if (!acceptsNavigationChild(over.kind, source.kind)) return;
    return { parentId: over.id, before: undefined };
  }
  const parent = entries.find((item) => item.id === over.parentId);
  if (parent && (parent.id === source.id || !acceptsNavigationChild(parent.kind, source.kind)))
    return;
  const siblings = entries.filter(
    (item) => item.parentId === over.parentId && item.id !== source.id,
  );
  const next = siblings[siblings.findIndex((item) => item.id === over.id) + 1];
  return { parentId: over.parentId ?? '', before: position === 'after' ? next?.id : over.id };
}

export function removeMenuEntry(
  entries: readonly NavigationAuthoringEntry[],
  id: string,
): NavigationAuthoringEntry[] {
  const parentId = entries.find((item) => item.id === id)?.parentId ?? null;
  return entries
    .filter((item) => item.id !== id)
    .map((item) => (item.parentId === id ? { ...item, parentId } : item));
}
