<script setup lang="ts">
import { useLabels } from '@core/i18n/use-labels';
import AppIcon from './AppIcon.vue';
defineProps<{
  message?: string;
}>();
const { t } = useLabels();
</script>
<template>
  <div class="flex flex-col items-center justify-center gap-3 p-12 text-muted">
    <AppIcon name="inbox" class="size-8" />
    <p>{{ message ?? t('empty') }}</p>
    <slot />
  </div>
</template>
