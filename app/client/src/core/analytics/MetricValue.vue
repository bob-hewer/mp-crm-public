<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
const props = defineProps<{ text: string; alignment?: 'left' | 'center' | 'right' }>();
const glyphs = ref<SVGTextElement>();
const box = ref('0 0 100 100');
const ready = ref(false);
const alignment = computed(() =>
  props.alignment === 'right' ? 'xMaxYMid' : props.alignment === 'center' ? 'xMidYMid' : 'xMinYMid',
);
function measure() {
  const bounds = glyphs.value?.getBBox?.();
  if (!bounds?.width || !bounds.height) return;
  // Fit the actual rendered glyphs, rather than a guessed digit count or viewport width.
  box.value = `${bounds.x - 1} ${bounds.y - 1} ${bounds.width + 2} ${bounds.height + 2}`;
  ready.value = true;
}
watch(() => props.text, measure, { flush: 'post' });
onMounted(() => {
  measure();
  document.fonts?.addEventListener('loadingdone', measure);
});
onBeforeUnmount(() => document.fonts?.removeEventListener('loadingdone', measure));
</script>
<template>
  <svg
    class="metric-value"
    :viewBox="box"
    :preserveAspectRatio="`${alignment} meet`"
    role="img"
    :aria-label="text"
  >
    <text ref="glyphs" :opacity="ready ? 1 : 0" x="0" y="0">{{ text }}</text>
  </svg>
</template>
<style scoped>
.metric-value {
  display: block;
  width: 100%;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: visible;
}
text {
  font-family: inherit;
  font-size: 100px;
  font-variant-numeric: tabular-nums;
  fill: currentColor;
}
</style>
