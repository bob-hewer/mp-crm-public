import { nextTick, readonly, shallowRef } from 'vue';
import type { Router, RouteLocationNormalized } from 'vue-router';

/** Give an already-mounted indicator a paint opportunity before synchronous view work. */
export async function navigationPaint() {
  await nextTick();
  if (typeof document === 'undefined' || document.visibilityState === 'hidden') return;
  await new Promise<void>((resolve) => {
    let frame = 0;
    const finish = () => {
      cancelAnimationFrame(frame);
      clearTimeout(timeout);
      resolve();
    };
    // Background/throttled renderers must not turn the paint yield into a long wait.
    const timeout = setTimeout(finish, 80);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(finish);
    });
  });
}

export function createNavigationFeedback(paint: () => Promise<void> = navigationPaint) {
  const pending = shallowRef(false);
  let generation = 0;
  function begin() {
    const current = ++generation;
    pending.value = true;
    return {
      ready: paint(),
      async finish() {
        await paint();
        if (current !== generation) return;
        pending.value = false;
      },
    };
  }
  return { pending: readonly(pending), begin };
}

type Feedback = ReturnType<typeof createNavigationFeedback>;
const instances = new WeakMap<Router, Feedback>();
export function navigationFeedback(router: Router) {
  return instances.get(router);
}

/** One owner per router. Older/cancelled navigation cannot hide a newer indicator. */
export function installNavigationFeedback(router: Router, feedback = createNavigationFeedback()) {
  instances.set(router, feedback);
  const transitions = new WeakMap<RouteLocationNormalized, ReturnType<Feedback['begin']>>();
  router.beforeEach(async (to) => {
    const transition = feedback.begin();
    transitions.set(to, transition);
    await transition.ready;
  });
  router.afterEach((to) => {
    void transitions.get(to)?.finish();
  });
  router.onError((_error, to) => {
    void transitions.get(to)?.finish();
  });
  return feedback;
}
