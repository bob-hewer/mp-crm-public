<script setup lang="ts">
import { computed } from 'vue';
import AttachmentLinks from '@core/collaboration/AttachmentLinks.vue';
import type { FieldSize } from '../field-theme';
const props = defineProps<{ value: unknown; objectKey?: string; size?: FieldSize }>();
const ids = computed(() =>
  Array.isArray(props.value)
    ? props.value.filter((id): id is string => typeof id === 'string')
    : [],
);
</script>
<template>
  <AttachmentLinks v-if="objectKey && ids.length" :object-key="objectKey" :ids="ids" :size="size" />
  <span v-else></span>
</template>
