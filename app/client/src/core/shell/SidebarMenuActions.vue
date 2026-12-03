<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import type { DropdownMenuItem } from '@nuxt/ui';

defineProps<{
  items: DropdownMenuItem[];
  label: string;
  root?: boolean;
  create?: boolean;
  disabled?: boolean;
}>();
</script>
<template>
  <UDropdownMenu :items="items">
    <UButton
      :aria-label="label"
      :disabled="disabled"
      :icon="root || create ? 'i-tabler-plus' : 'i-tabler-dots-vertical'"
      :label="root ? label : undefined"
      color="neutral"
      variant="ghost"
      size="xs"
      class="shrink-0"
    />
  </UDropdownMenu>
</template>
