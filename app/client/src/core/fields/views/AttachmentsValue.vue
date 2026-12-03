<script setup lang="ts">
import { computed } from 'vue';
import AttachmentLinks from '@core/collaboration/AttachmentLinks.vue';
const props = defineProps<{ value: unknown; objectKey?: string }>();
const ids = computed(() =>
  Array.isArray(props.value)
    ? props.value.filter((id): id is string => typeof id === 'string')
    : [],
);
</script>
<template>
  <div v-if="objectKey && ids.length" class="grid gap-3">
    <AttachmentLinks v-for="id in ids" :key="id" :object-key="objectKey" :ids="[id]" />
  </div>
  <span v-else></span>
</template>
