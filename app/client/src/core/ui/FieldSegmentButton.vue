<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import AppIcon from './AppIcon.vue';

withDefaults(defineProps<{ label: string; icon?: string; title?: string }>(), {
  icon: 'list-search',
});
</script>

<template>
  <UButton
    type="button"
    color="neutral"
    variant="ghost"
    square
    class="field-segment-button transition-none"
    :aria-label="label"
    :title="title ?? label"
  >
    <slot><AppIcon :name="icon" :size="16" class="size-4 shrink-0" /></slot>
  </UButton>
</template>
