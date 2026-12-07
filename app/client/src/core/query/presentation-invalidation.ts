import type { QueryClient, QueryFilters } from '@tanstack/vue-query';

export function tableColoringObject(path: string): string | undefined {
  return /^objects\/([A-Z][A-Za-z0-9]*)\/views\/table-coloring$/.exec(path)?.[1];
}

const cardLayouts = new Set(['detail', 'create', 'compact', 'mobile_create', 'mobile_detail']);

/** Return only dependencies of these published presentation files in the local cache. */
export function presentationFilters(paths: readonly string[]): QueryFilters[] | undefined {
  const layouts = new Map<string, Set<string>>();
  const locales = new Set<string>();
  let navigation = false;
  let preferences = false;
  for (const path of paths) {
    if (tableColoringObject(path)) continue;
    if (path === 'settings/preferences.json') {
      preferences = true;
      continue;
    }
    if (path === 'navigation/main.json') {
      navigation = true;
      continue;
    }
    const layout =
      /^objects\/([A-Z][A-Za-z0-9]*)\/layouts\/(detail|create|compact|mobile_detail|mobile_create|kanban|list)\.json$/.exec(
        path,
      );
    if (layout?.[1] && layout[2]) {
      const kinds = layouts.get(layout[1]) ?? new Set<string>();
      // Card templates and mobile/compact modes use the same migrated detail source.
      if (cardLayouts.has(layout[2])) for (const kind of cardLayouts) kinds.add(kind);
      else kinds.add(layout[2]);
      layouts.set(layout[1], kinds);
      continue;
    }
    const locale =
      /^i18n\/([a-z]{2,3}(?:-[A-Z]{2})?)\/common\.json$/.exec(path)?.[1] ??
      /^objects\/[A-Z][A-Za-z0-9]*\/i18n\/([a-z]{2,3}(?:-[A-Z]{2})?)\.json$/.exec(path)?.[1];
    if (!locale) return;
    locales.add(locale);
  }
  const filters: QueryFilters[] = [];
  if (preferences) filters.push({ queryKey: ['preferences'] });
  if (navigation) filters.push({ queryKey: ['navigation'] });
  if (locales.size)
    filters.push({
      queryKey: ['translations'],
      predicate: ({ queryKey, state }) => {
        const requested = String(queryKey[1]);
        const data = state.data;
        const served =
          data && typeof data === 'object' && 'locale' in data ? data.locale : undefined;
        return (
          locales.has(requested) ||
          (typeof served === 'string' ? locales.has(served) : locales.has('en'))
        );
      },
    });
  if (layouts.size)
    filters.push({
      queryKey: ['metadata'],
      predicate: ({ queryKey }) => {
        const kinds = layouts.get(String(queryKey[2]));
        return queryKey[1] === 'layout'
          ? kinds?.has(String(queryKey[3])) === true
          : queryKey[1] === 'object' && kinds?.has('detail') === true;
      },
    });
  if ([...layouts.values()].some((kinds) => kinds.has('list')))
    filters.push({
      queryKey: ['records'],
      predicate: ({ queryKey: [, object, type] }) =>
        (type === 'page' || type === 'widget-table') &&
        typeof object === 'string' &&
        layouts.get(object)?.has('list') === true,
    });
  return filters;
}

export async function refreshPresentation(cache: QueryClient, filters: readonly QueryFilters[]) {
  // Cancel initial in-flight reads as well as refetches started before publication.
  await Promise.all(filters.map((filter) => cache.cancelQueries(filter)));
  await Promise.all(filters.map((filter) => cache.invalidateQueries(filter)));
}
