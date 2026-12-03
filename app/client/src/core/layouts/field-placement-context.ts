import type { ComputedRef, InjectionKey } from 'vue';
import type { LayoutWidget } from './widget-contracts';
export const fieldPlacementContext: InjectionKey<ComputedRef<LayoutWidget>> =
  Symbol('field-placement');

export const relatedSectionToolbar = Symbol('Related section toolbar') as InjectionKey<
  (widget: LayoutWidget) => HTMLElement | undefined
>;
