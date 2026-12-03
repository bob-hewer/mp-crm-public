import { computed, onActivated, onDeactivated, provide, ref } from 'vue';
import { useViewActivity, viewActivity } from '@core/runtime/view-activity';

/** KeepAlive preserves drafts, while inactive tabs suspend their server subscriptions. */
export function useActiveCollaborationTab() {
  const inherited = useViewActivity();
  const active = ref(true);
  const visible = computed(() => inherited() && active.value);
  onActivated(() => (active.value = true));
  onDeactivated(() => (active.value = false));
  provide(viewActivity, () => visible.value);
  return visible;
}

export function useCollaborationTabActive() {
  return computed(useViewActivity());
}
