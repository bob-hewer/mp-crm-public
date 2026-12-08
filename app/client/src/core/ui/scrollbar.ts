import { onScopeDispose } from 'vue';
import { useEventListener } from '@vueuse/core';

export const scrollbarHideDelay = 700;

export function useApplicationScrollbars() {
  const timers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();
  // Capture scroll from both the app body and the portalled Nuxt UI viewports.
  useEventListener(
    document,
    'scroll',
    ({ target }) => {
      if (!(target instanceof HTMLElement) || !target.matches('.app-menu-viewport, .app-body *'))
        return;
      if (target.classList.contains('menu-overlay-viewport')) return;
      clearTimeout(timers.get(target));
      target.classList.add('is-scrolling');
      timers.set(
        target,
        setTimeout(() => {
          target.classList.remove('is-scrolling');
          timers.delete(target);
        }, scrollbarHideDelay),
      );
    },
    { capture: true, passive: true },
  );

  onScopeDispose(() => {
    for (const [element, timer] of timers) {
      clearTimeout(timer);
      element.classList.remove('is-scrolling');
    }
  });
}
