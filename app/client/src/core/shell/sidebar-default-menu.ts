import { buildMenu } from './navigation';
import type { NavigationEntry } from '@core/resources/contracts';
import type { NavigationAuthoringEntry } from './navigation-authoring';

/** Materialize the visible default menu only when an administrator customizes it. */
export function defaultMenuEntries(source: readonly NavigationEntry[]): NavigationAuthoringEntry[] {
  const entries: NavigationAuthoringEntry[] = [];
  for (const group of buildMenu(source)) {
    if (group.label)
      entries.push({
        id: crypto.randomUUID(),
        kind: 'section',
        label: group.label,
        parentId: null,
      });
    for (const item of group.items)
      if (item.objectKey)
        entries.push({
          id: crypto.randomUUID(),
          kind: 'object',
          objectKey: item.objectKey,
          label: item.label,
          parentId: null,
        });
  }
  return entries;
}
