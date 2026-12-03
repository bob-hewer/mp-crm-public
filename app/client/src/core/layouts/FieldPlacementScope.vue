<script setup lang="ts">
import { computed, provide } from 'vue';
import type { LayoutWidget } from './widget-contracts';
import { fieldPlacementContext } from './field-placement-context';
const props = defineProps<{ widget: LayoutWidget }>();
provide(
  fieldPlacementContext,
  computed(() => props.widget),
);
</script>
<template><slot /></template>
