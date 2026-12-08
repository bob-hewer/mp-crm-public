import type { ComputedRef, InjectionKey } from 'vue';

export const fieldSegmentContext: InjectionKey<ComputedRef<boolean>> = Symbol('field-segments');
