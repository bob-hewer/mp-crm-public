<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { fieldFocusClasses } from '@core/fields/field-theme';

withDefaults(
  defineProps<{
    color?: 'primary' | 'neutral';
    variant?: 'link' | 'ghost';
    size?: 'xs' | 'sm' | 'md';
    icon?: string;
    disabled?: boolean;
  }>(),
  { color: 'primary', variant: 'link' },
);
</script>

<template>
  <UButton
    type="button"
    :color="color"
    :variant="variant"
    :size="size"
    :icon="icon"
    :disabled="disabled"
    :square="!$slots.default"
    :ui="{ base: fieldFocusClasses.button }"
  >
    <slot />
  </UButton>
</template>
