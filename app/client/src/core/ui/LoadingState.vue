<script setup lang="ts">
import { useLabels } from '@core/i18n/use-labels';
import AppIcon from './AppIcon.vue';
const { t } = useLabels();
</script>
<template>
  <div role="status" class="flex items-center justify-center gap-3 p-12 text-muted">
    <AppIcon name="loader-circle" class="size-5 animate-spin" />{{ t('loading') }}
  </div>
</template>
