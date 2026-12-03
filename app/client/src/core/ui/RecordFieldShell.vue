<script setup lang="ts">
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import { accentHighlight } from './accent-highlight';
import { fieldEditingPort } from '@core/fields/field-editing';
import {
  fieldHighlightsPort,
  fieldAddressKey,
  type FieldAddress,
} from '@core/fields/field-highlight';
const props = defineProps<{ compact?: boolean; address?: FieldAddress }>();
const highlights = inject(fieldHighlightsPort, undefined);
const editing = inject(fieldEditingPort, undefined);
const root = ref<HTMLElement>();
let release: (() => void) | undefined;
watch(
  () => props.address && fieldAddressKey(props.address),
  () => {
    release?.();
    release = props.address && editing?.watch(props.address);
  },
  { immediate: true },
);
onBeforeUnmount(() => release?.());
const pulse = computed(
  () => props.address && highlights?.pulses.get(fieldAddressKey(props.address)),
);
watch(
  pulse,
  (value) => {
    if (value && root.value) accentHighlight(root.value);
  },
  { flush: 'post' },
);
</script>

<template>
  <div
    ref="root"
    class="record-field-shell group min-w-0 relative"
    :class="compact ? '' : 'grid gap-1 py-1'"
    :data-highlight="pulse"
  >
    <slot />
  </div>
</template>
<style>
.record-field-shell {
  border-radius: 6px;
}
</style>
