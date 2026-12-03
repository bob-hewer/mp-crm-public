import type { ComputedRef, InjectionKey } from 'vue';

/** AppShell projects native user preferences into every drawer, including nested records. */
export const cardShellSettings = Symbol('Card shell settings') as InjectionKey<{
  widths: ComputedRef<{ standard: number; full: number }>;
  resize(full: boolean, width: number): void;
  expanded(token: symbol, active: boolean): void;
}>;
