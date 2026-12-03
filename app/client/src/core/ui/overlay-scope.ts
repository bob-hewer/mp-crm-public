import {
  computed,
  inject,
  onBeforeUnmount,
  provide,
  shallowReactive,
  toValue,
  watch,
  type InjectionKey,
  type MaybeRefOrGetter,
} from 'vue';

interface OverlayScope {
  setChild(key: symbol, child?: OverlayChild): void;
}
interface OverlayChild {
  active: boolean;
  requestLeave(): Promise<boolean>;
}
const overlayScopeKey: InjectionKey<OverlayScope> = Symbol('Overlay ownership');

/** An open child owns focus and dismissal even when it is a body-teleported drawer. */
export function provideOverlayScope(
  active: MaybeRefOrGetter<boolean>,
  leave?: () => Promise<boolean>,
) {
  const parent = inject(overlayScopeKey, undefined);
  const children = shallowReactive(new Map<symbol, OverlayChild>());
  const key = Symbol('Child overlay');
  const suspended = computed(() => [...children.values()].some((child) => child.active));
  let leaving = false;
  async function requestLeave(): Promise<boolean> {
    if (leaving) return false;
    leaving = true;
    try {
      for (const child of [...children.values()].reverse())
        if (!(await child.requestLeave())) return false;
      return leave ? await leave() : true;
    } finally {
      leaving = false;
    }
  }
  provide(overlayScopeKey, {
    setChild(child, scope) {
      if (scope) children.set(child, scope);
      else children.delete(child);
    },
  });
  watch(
    () => toValue(active) || suspended.value,
    (opened) => parent?.setChild(key, { active: opened, requestLeave }),
    { immediate: true, flush: 'sync' },
  );
  onBeforeUnmount(() => parent?.setChild(key));
  return { suspended, requestLeave };
}
