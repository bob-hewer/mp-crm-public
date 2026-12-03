import { computed, inject, onScopeDispose, watchEffect } from 'vue';
import { useRoute } from 'vue-router';
import type { BreadcrumbItem } from '@nuxt/ui';
import { breadcrumbContext } from './breadcrumb-context';

/** Pages publish navigation data; only the application header renders it. */
export function usePageBreadcrumbs(items: () => BreadcrumbItem[], priority = 0) {
  const entries = inject(breadcrumbContext, undefined);
  // Embedded cards and component previews may be mounted outside the application shell.
  if (!entries) return;
  const route = useRoute();
  const owner = Symbol('page');
  watchEffect(() => entries.set(owner, { path: route.path, priority, items: items() }));
  onScopeDispose(() => entries.delete(owner));
}

export function useCurrentBreadcrumbs() {
  const entries = inject(breadcrumbContext);
  if (!entries) throw new Error('Application breadcrumbs provider is missing');
  const route = useRoute();
  return computed(
    () =>
      [...entries.values()]
        .filter((entry) => entry.path === route.path && entry.items.length)
        .sort((a, b) => b.priority - a.priority)[0]?.items ?? [],
  );
}
