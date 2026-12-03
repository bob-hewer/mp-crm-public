<script setup lang="ts">
import { nextTick, ref, shallowRef, watch } from 'vue';

const props = withDefaults(
  defineProps<{ destination?: HTMLElement; restoreFocus?: boolean; inert?: boolean }>(),
  { restoreFocus: true },
);
const content = ref<HTMLElement>();
const projection = shallowRef<HTMLElement>();
let scroll: { element: HTMLElement; top: number; left: number }[] = [];
let focused: HTMLElement | undefined;

function prepareMove() {
  const root = content.value;
  if (!root) return;
  scroll = Array.from(root.querySelectorAll<HTMLElement>('*'))
    .filter((element) => element.scrollTop !== 0 || element.scrollLeft !== 0)
    .map((element) => ({ element, top: element.scrollTop, left: element.scrollLeft }));
  if (document.activeElement instanceof HTMLElement && root.contains(document.activeElement))
    focused = document.activeElement;
}
watch(
  () => props.destination,
  async (destination) => {
    if (!destination) return;
    // Mount into the actual surface, never into the background before Reka's
    // hideOthers pass. Keep the old (temporarily detached) host during a move so
    // an aria-live subtree cannot leave sticky aria-hidden flags on the editor.
    projection.value = destination;
    await nextTick();
    for (const { element, top, left } of scroll) element.scrollTo({ top, left });
    if (props.restoreFocus && focused?.isConnected) {
      focused.focus({ preventScroll: true });
      focused = undefined;
    }
  },
  { immediate: true },
);
defineExpose({ prepareMove });
</script>

<template>
  <Teleport v-if="projection" :to="projection">
    <div ref="content" class="retained-content" :inert="inert"><slot /></div>
  </Teleport>
</template>

<style scoped>
.retained-content {
  display: contents;
}
</style>
