<script setup lang="ts">
import { computed } from 'vue';
import ULink from '@nuxt/ui/components/Link.vue';
import { safeEmailUrl } from '../contact-values';
const props = defineProps<{ text: string; value: unknown }>();
const href = computed(() => safeEmailUrl(props.value));
</script>
<template>
  <ULink v-if="href" :href="href" raw class="field-link break-all">{{ text }}</ULink>
  <span v-else>{{ text }}</span>
</template>
