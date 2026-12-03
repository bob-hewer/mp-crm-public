<script setup lang="ts">
import type { FieldDescriptor } from '@core/metadata/contracts';
defineProps<{ text: string; field: FieldDescriptor; value: unknown }>();
</script>

<template>
  <span class="field-currency">{{ text }}</span>
</template>
