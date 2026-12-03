<script setup lang="ts">
import { computed } from 'vue';
import type { FieldDescriptor } from '@core/metadata/contracts';
import { safeWebUrl } from '../handlers/url-handler';

const props = defineProps<{
  text: string;
  value: unknown;
  field: FieldDescriptor;
}>();
const href = computed(() => safeWebUrl(props.value));
</script>

<template>
  <a
    v-if="href"
    :href="href"
    target="_blank"
    rel="noopener noreferrer"
    class="field-link break-all"
    >{{ text }}</a
  >
  <span v-else>{{ text }}</span>
</template>
