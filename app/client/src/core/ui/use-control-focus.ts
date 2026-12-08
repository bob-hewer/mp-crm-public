import { ref } from 'vue';
import type { FieldVariant } from '@core/fields/field-theme';

/** A composite field may contain several independent input controls. */
export function useControlFocus(quiet: () => boolean, fallback: () => FieldVariant | undefined) {
  const active = ref<string | number>();
  return {
    isActive(key: string | number) {
      return active.value === key;
    },
    variant(key: string | number) {
      const variant = fallback();
      if (variant === 'none') return variant;
      return quiet() ? (active.value === key ? 'outline' : 'ghost') : variant;
    },
    focus(key: string | number) {
      active.value = key;
    },
    blur(key: string | number, event?: FocusEvent) {
      if (
        event?.relatedTarget instanceof Element &&
        event.relatedTarget
          .closest('[data-control-action]')
          ?.getAttribute('data-control-action') === String(key)
      )
        return;
      if (active.value === key) active.value = undefined;
    },
  };
}
