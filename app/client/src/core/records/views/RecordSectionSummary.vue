<script setup lang="ts">
import AppIcon from '@core/ui/AppIcon.vue';

withDefaults(defineProps<{ expanded?: boolean; count?: number | string }>(), {
  expanded: undefined,
});
</script>

<template>
  <component
    :is="expanded === undefined ? 'summary' : 'button'"
    :type="expanded === undefined ? undefined : 'button'"
    :aria-expanded="expanded"
    class="record-section-heading list-none"
  >
    <AppIcon name="chevron-right" :size="14" class="shrink-0" />
    <slot />
    <span v-if="count !== undefined" class="text-muted">{{ count }}</span>
  </component>
</template>

<style scoped>
.record-section-heading {
  display: flex;
  width: 100%;
  align-items: center;
  gap: 6px;
  min-height: 37px;
  padding: 8px 0;
  font-size: 0.875rem;
  line-height: 20px;
  font-weight: 500;
  text-align: start;
  cursor: pointer;
}
.record-section-heading > :deep(svg:first-child) {
  width: 14px;
  height: 14px;
  flex: none;
}
.record-section-heading::-webkit-details-marker {
  display: none;
}
details[open] > summary.record-section-heading > :first-child,
.record-section-heading[aria-expanded='true'] > :first-child {
  transform: rotate(90deg);
}
</style>
