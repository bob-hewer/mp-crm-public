<script setup lang="ts">
import { computed } from 'vue';
import { resolveIconComponent } from './icon-catalogue';

const props = withDefaults(
  defineProps<{
    name?: string;
    class?: string;
    size?: number;
    stroke?: number;
  }>(),
  { name: 'object', size: 20, stroke: 2 },
);

const icon = computed(() => resolveIconComponent(props.name));
</script>

<template>
  <component
    :is="icon"
    :size="size"
    :stroke-width="stroke"
    :class="props.class ?? 'size-5 shrink-0'"
    aria-hidden="true"
  />
</template>
