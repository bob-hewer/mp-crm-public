<script setup lang="ts">
const props = defineProps<{ label: string; min: number; max: number }>();
const width = defineModel<number>({ required: true });
function set(value: number) {
  width.value = Math.max(props.min, Math.min(props.max, value));
}
function resize(event: PointerEvent) {
  const el = event.currentTarget as HTMLElement;
  const origin = event.clientX;
  const old = el.parentElement?.getBoundingClientRect().width ?? width.value;
  const move = (e: PointerEvent) => {
    set(old + e.clientX - origin);
  };
  const stop = () => {
    el.removeEventListener('pointermove', move);
    el.removeEventListener('lostpointercapture', stop);
  };
  el.setPointerCapture(event.pointerId);
  el.addEventListener('pointermove', move);
  el.addEventListener('lostpointercapture', stop);
}
</script>
<template>
  <div
    role="separator"
    :aria-label="label"
    :aria-valuemin="min"
    :aria-valuemax="max"
    aria-orientation="vertical"
    :aria-valuenow="width"
    tabindex="0"
    class="absolute inset-y-0 -right-1 z-10 w-2 cursor-col-resize touch-none"
    @pointerdown="resize"
    @keydown.left.prevent="set(width - 16)"
    @keydown.right.prevent="set(width + 16)"
  />
</template>
