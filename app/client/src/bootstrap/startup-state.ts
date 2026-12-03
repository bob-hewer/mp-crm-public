import { shallowRef } from 'vue';
/** Owned by one application instance, not a process-global service locator. */
export function createStartupState() {
  return { error: shallowRef<unknown>(), pending: shallowRef(true) };
}
export type StartupState = ReturnType<typeof createStartupState>;
