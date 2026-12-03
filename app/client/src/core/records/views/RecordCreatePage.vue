<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { recordDetailRoute, recordsRoute } from '@core/routing/routes';
import RecordOpeningHost from './RecordOpeningHost.vue';
import type { RecordEnvelope } from '../contracts';
const route = useRoute();
const router = useRouter();
const key = computed(() => String(route.params['objectKey']));
const completed = ref(false);
async function created(record: RecordEnvelope) {
  completed.value = true;
  await nextTick();
  await router.replace(recordDetailRoute(key.value, record.id));
}
async function close() {
  if (completed.value) return;
  completed.value = true;
  await nextTick();
  await router.push(recordsRoute(key.value));
}
</script>
<template>
  <RecordOpeningHost
    v-if="!completed"
    :object-key="key"
    context="direct"
    @created="created"
    @close="close"
  />
</template>
