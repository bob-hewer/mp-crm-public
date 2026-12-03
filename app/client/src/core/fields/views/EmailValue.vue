<script setup lang="ts">
import { computed } from 'vue';
import { safeEmailUrl } from '../contact-values';
const props = defineProps<{ text: string; value: unknown }>();
const href = computed(() => safeEmailUrl(props.value));
</script>
<template>
  <a v-if="href" :href="href" class="field-link break-all">{{ text }}</a>
  <span v-else>{{ text }}</span>
</template>
