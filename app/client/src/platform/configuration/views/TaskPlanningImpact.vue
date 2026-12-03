<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';

import { computed } from 'vue';

import { useQuery } from '@tanstack/vue-query';

import { requireInjection } from '@core/runtime/injection';

import { recordsPort } from '@core/runtime/ports';

import ErrorState from '@core/ui/ErrorState.vue';
const uiText = useUiText();
const props = defineProps<{ objectKey: string }>();

const api = requireInjection(recordsPort);

const impact = useQuery({
  queryKey: computed(() => ['planning', 'impact', props.objectKey]),

  queryFn: ({ signal }) => api.crmTaskImpact(props.objectKey, signal),
});
</script>

<template>
  <p class="mb-2 text-sm"><slot /></p>

  <ErrorState v-if="impact.error.value" :error="impact.error.value" @retry="impact.refetch()" />

  <p v-else class="text-sm text-muted" aria-live="polite">
    {{
      impact.data.value
        ? uiText('settingsAffectedRecords') + impact.data.value.count
        : uiText('settingsCountingRecords')
    }}
  </p>
</template>
