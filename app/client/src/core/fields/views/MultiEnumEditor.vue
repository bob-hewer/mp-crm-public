<script setup lang="ts">
import EnumSelection from './EnumSelection.vue';
import type { ControlProps } from './control-props';

defineOptions({ ownsFieldSegments: true });
const props = defineProps<ControlProps & { segmented?: boolean }>();
const emit = defineEmits<{ change: [value: string | boolean]; activate: [] }>();
</script>

<template>
  <EnumSelection
    v-bind="props"
    multiple
    @change="emit('change', $event)"
    @activate="emit('activate')"
  >
    <template v-if="$slots.fx" #fx><slot name="fx" /></template>
  </EnumSelection>
</template>
