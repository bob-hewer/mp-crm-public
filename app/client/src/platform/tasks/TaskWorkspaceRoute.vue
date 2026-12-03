<script setup lang="ts">
import { defineAsyncComponent } from 'vue';
import { useRoute } from 'vue-router';
const route = useRoute();
const TaskWorkspace = defineAsyncComponent(() => import('./TasksWorkspace.vue'));
const ResourceWorkspace = defineAsyncComponent(() => import('./ResourcePlanningPage.vue'));
</script>
<template>
  <ResourceWorkspace v-if="route.params.section === 'resources'" />
  <TaskWorkspace v-else />
</template>
