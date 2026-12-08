<script setup lang="ts">
import { computed } from 'vue';
import ULink from '@nuxt/ui/components/Link.vue';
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
  <ULink
    v-if="href"
    :href="href"
    target="_blank"
    rel="noopener noreferrer"
    raw
    class="field-link break-all"
    >{{ text }}</ULink
  >
  <span v-else>{{ text }}</span>
</template>
