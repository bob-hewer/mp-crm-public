<script setup lang="ts">
import type { FieldDescriptor } from '@core/metadata/contracts';

defineProps<{
  text: string;
  value: unknown;
  field: FieldDescriptor;
}>();
</script>

<template>
  <span
    :class="
      field.resultType === 'long_text' ? 'whitespace-pre-wrap break-words' : 'min-w-0 truncate'
    "
    >{{ text }}</span
  >
</template>
