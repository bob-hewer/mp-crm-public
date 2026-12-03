<script setup lang="ts">
import { ref } from 'vue';
defineProps<{ summary: string; value: unknown }>();
const open = ref(false);
function toggle(event: Event) {
  open.value = (event.currentTarget as HTMLDetailsElement).open;
}
</script>
<template>
  <details class="mt-2 text-xs" @toggle="toggle">
    <summary>{{ summary }}</summary>
    <pre v-if="open" class="mt-2 overflow-auto whitespace-pre-wrap">{{
      JSON.stringify(value, null, 2)
    }}</pre>
  </details>
</template>
