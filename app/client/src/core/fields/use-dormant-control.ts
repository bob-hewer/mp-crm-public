import { nextTick, ref, watch, type ComponentPublicInstance } from 'vue';
import { editableFieldControl } from '@core/ui/focus-field-control';

/** Preserve the selected date/time segment when its editing tree is activated. */
export function useDormantControl(dormant: () => boolean | undefined) {
  const control = ref<ComponentPublicInstance>();
  function root() {
    const value: unknown = control.value?.$el;
    let node = value instanceof Node ? value : null;
    // Nuxt's reusable segment template precedes its real root with a comment.
    while (node && !(node instanceof Element)) node = node.nextSibling;
    return node instanceof Element ? node : undefined;
  }
  watch(
    dormant,
    (value, previous) => {
      if (value || !previous) return;
      const before = root();
      const focused = document.activeElement;
      if (
        !(before instanceof Element) ||
        !(focused instanceof Element) ||
        !before.contains(focused)
      )
        return;
      const segment = focused.getAttribute('data-segment');
      const label = focused.getAttribute('aria-label');
      void nextTick(() => {
        if (document.activeElement !== focused && document.activeElement !== document.body) return;
        const after = root();
        if (!(after instanceof Element)) return;
        const target = [...after.querySelectorAll<HTMLElement>('[data-segment],button')].find(
          (element) =>
            segment
              ? element.getAttribute('data-segment') === segment
              : element.getAttribute('aria-label') === label,
        );
        (
          target ?? (after instanceof HTMLElement ? editableFieldControl(after) : undefined)
        )?.focus();
      });
    },
    { flush: 'pre' },
  );
  return {
    root,
    bind(value: Element | ComponentPublicInstance | null) {
      control.value = value && '$el' in value ? value : undefined;
    },
  };
}
