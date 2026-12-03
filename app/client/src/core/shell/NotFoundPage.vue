<script setup lang="ts">
import UButton from '@nuxt/ui/components/Button.vue';
import { useLabels } from '@core/i18n/use-labels';
import { usePageBreadcrumbs } from './breadcrumbs';
const { t } = useLabels();
usePageBreadcrumbs(() => [{ label: `404 · ${t('notFound')}` }]);
</script>
<template>
  <section class="grid gap-4 place-items-center py-20">
    <h1 class="text-xl font-semibold">404 · {{ t('notFound') }}</h1>
    <UButton to="/" color="neutral" variant="outline">{{ t('home') }}</UButton>
  </section>
</template>
