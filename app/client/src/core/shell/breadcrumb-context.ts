import { provide, shallowReactive, type InjectionKey } from 'vue';
import type { BreadcrumbItem } from '@nuxt/ui';

type BreadcrumbEntries = Map<symbol, { path: string; priority: number; items: BreadcrumbItem[] }>;
export const breadcrumbContext: InjectionKey<BreadcrumbEntries> = Symbol('Application breadcrumbs');
export function provideBreadcrumbs() {
  const entries = shallowReactive<BreadcrumbEntries>(new Map());
  provide(breadcrumbContext, entries);
  return entries;
}
