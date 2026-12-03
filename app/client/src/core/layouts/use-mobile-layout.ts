import {
  ref,
  computed,
  inject,
  provide,
  onMounted,
  onBeforeUnmount,
  type ComputedRef,
  type InjectionKey,
  type MaybeRefOrGetter,
  toValue,
} from 'vue';
import { mobileInterface } from './card-presentation';

const mobileLayoutKey = Symbol('Mobile interface') as InjectionKey<ComputedRef<boolean>>;

function detectMobileLayout(
  preference?: MaybeRefOrGetter<'auto' | 'desktop' | 'mobile' | undefined>,
) {
  const coarse = window.matchMedia('(pointer: coarse)');
  const hover = window.matchMedia('(hover: none)');
  const generation = ref(0);
  const changed = () => {
    generation.value++;
  };
  const mobile = computed(() => {
    void generation.value;
    const hints = 'userAgentData' in navigator ? navigator.userAgentData : undefined;
    const mobileHint =
      hints && typeof hints === 'object' && 'mobile' in hints && typeof hints.mobile === 'boolean'
        ? hints.mobile
        : undefined;
    return mobileInterface({
      preference: toValue(preference),
      viewportWidth: window.innerWidth,
      coarsePointer: coarse.matches,
      noHover: hover.matches,
      mobileHint,
      userAgent: navigator.userAgent,
      platform: navigator.platform,
      maxTouchPoints: navigator.maxTouchPoints,
    });
  });
  onMounted(() => {
    coarse.addEventListener('change', changed);
    hover.addEventListener('change', changed);
    window.addEventListener('resize', changed);
  });
  onBeforeUnmount(() => {
    coarse.removeEventListener('change', changed);
    hover.removeEventListener('change', changed);
    window.removeEventListener('resize', changed);
  });
  return mobile;
}

export function provideMobileLayout(
  preference: MaybeRefOrGetter<'auto' | 'desktop' | 'mobile' | undefined>,
) {
  const mobile = detectMobileLayout(preference);
  provide(mobileLayoutKey, mobile);
  return mobile;
}

export function useMobileLayout() {
  return inject(mobileLayoutKey, undefined) ?? detectMobileLayout();
}
