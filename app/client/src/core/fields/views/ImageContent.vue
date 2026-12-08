<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import { requireInjection } from '@core/runtime/injection';
import { collaborationPort } from '@core/collaboration/api';

const props = defineProps<{ objectKey: string; fileId: string }>();
const api = requireInjection(collaborationPort);
const file = useQuery({
  queryKey: computed(() => ['record-image', props.objectKey, props.fileId]),
  queryFn: ({ signal }) => api.content(props.objectKey, props.fileId, signal),
  staleTime: 60_000,
});
const source = ref<string>();
watch(
  () => file.data.value,
  (value, _previous, cleanup) => {
    const url = value ? URL.createObjectURL(value) : undefined;
    source.value = url;
    cleanup(() => {
      if (url) URL.revokeObjectURL(url);
    });
  },
  { immediate: true },
);
</script>
<template>
  <slot
    v-if="$slots.presentation"
    name="presentation"
    :source="file.error.value ? undefined : source"
  />
  <img v-else-if="file.data.value && !file.error.value" :src="source" alt="" />
  <slot v-else />
</template>
