import { inject, type InjectionKey } from 'vue';

/** Mounted views retain local state while suspending background reads. */
export const viewActivity = Symbol('View activity') as InjectionKey<() => boolean>;
export const useViewActivity = () => inject(viewActivity, () => true);
