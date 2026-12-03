<script setup lang="ts">
import { computed } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import RecordWorkspace from './RecordWorkspace.vue';
import { recordsRoute } from '@core/routing/routes';

const route = useRoute();
const router = useRouter();
const key = computed(() => String(route.params['objectKey']));
const id = computed(() => String(route.params['recordId']));
function back() {
  void router.push(recordsRoute(key.value));
}
</script>

<template>
  <RecordWorkspace page :object-key="key" :record-id="id" @archived="back" />
</template>
