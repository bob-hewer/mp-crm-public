<script setup lang="ts">
import type { RouteLocationRaw } from 'vue-router';
import { usePageBreadcrumbs } from '@core/shell/breadcrumbs';

interface PageBreadcrumb {
  label: string;
  to: RouteLocationRaw;
}

const props = defineProps<{
  title: string;
  subtitle?: string;
  breadcrumbs?: readonly PageBreadcrumb[];
}>();
usePageBreadcrumbs(() => [...(props.breadcrumbs ?? []), { label: props.title }]);
</script>

<template>
  <h1 class="sr-only">{{ title }}</h1>
  <header v-if="subtitle" class="mb-3 min-w-0">
    <p v-if="subtitle" class="mt-1.5 max-w-3xl text-sm leading-5 text-muted-foreground">
      {{ subtitle }}
    </p>
  </header>

  <div v-if="$slots.actions || $slots.default" class="page-actions">
    <slot name="actions"><slot /></slot>
  </div>
</template>
