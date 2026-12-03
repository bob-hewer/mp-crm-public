<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';

import RecordSectionSummary from '@core/records/views/RecordSectionSummary.vue';
import { computed, ref, watch } from 'vue';
import { useInfiniteQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import type { Filter } from '@core/records/contracts';
import { feedConditionMetadata, feedCriteria } from './feed-filters';
import { collaborationPort } from './api';
import { requireInjection } from '@core/runtime/injection';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import HistoryValue from './HistoryValue.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useActiveCollaborationTab } from './use-active-tab';
const uiText = useUiText();
const props = defineProps<{ objectKey: string; recordId: string; metadata: ObjectDescriptor }>();
const api = requireInjection(collaborationPort);
const labels = useLabels();
const active = useActiveCollaborationTab();
const filters = ref<Filter[]>([]);
const conditionMetadata = computed(() =>
  feedConditionMetadata(props.metadata, (key) => labels.field(props.objectKey, key)),
);
const knownAuthors = ref(new Map<string, string>());
const compiled = computed(() => {
  try {
    return { criteria: feedCriteria(filters.value, conditionMetadata.value), error: '' };
  } catch (error) {
    return {
      criteria: {},
      error: publicErrorDescription(error),
    };
  }
});
const filterError = computed(() => compiled.value.error);
function validateFilters(value: Filter[]) {
  feedCriteria(value, conditionMetadata.value);
}
const query = useInfiniteQuery({
  queryKey: computed(() => [
    'records',
    props.objectKey,
    props.recordId,
    'feed',
    compiled.value.criteria,
  ]),
  initialPageParam: undefined as number | undefined,
  enabled: computed(() => active.value && !filterError.value),
  queryFn: ({ pageParam, signal }) =>
    api.feed(props.objectKey, props.recordId, compiled.value.criteria, pageParam, signal),
  getNextPageParam: (last) => last.nextCursor ?? undefined,
});
watch(
  query.data,
  (data) => {
    for (const item of data?.pages.flatMap((page) => page.authors) ?? [])
      knownAuthors.value.set(item.id, item.label);
  },
  { immediate: true },
);
watch(
  () => [props.objectKey, props.recordId],
  () => {
    filters.value = [];
    knownAuthors.value.clear();
  },
);
const entries = computed(() =>
  filterError.value ? [] : (query.data.value?.pages.flatMap((page) => page.items) ?? []),
);
function authorLabel(id: string | null) {
  return id
    ? (knownAuthors.value.get(id) ?? translateUi('user'))
    : translateUi('collaborationSystem');
}
function definition(key: string) {
  return props.metadata.fields.find((item) => item.key === key);
}
</script>
<template>
  <div class="grid gap-4">
    <FilterBuilder v-model="filters" :metadata="conditionMetadata" :validate="validateFilters" />
    <ErrorState v-if="filterError" :error="filterError" />
    <ErrorState v-else-if="query.error.value" :error="query.error.value" @retry="query.refetch()" />
    <p v-else-if="query.isPending.value" class="text-muted">
      {{ uiText('collaborationLoadingFeed') }}
    </p>
    <p v-else-if="!entries.length" class="text-muted">
      {{ uiText('collaborationNoChangesDuringTheSelectedPeriod') }}
    </p>
    <details v-for="entry in entries" :key="entry.id" class="rounded-lg border border-default p-4">
      <RecordSectionSummary>
        <strong>{{ authorLabel(entry.authorId) }}</strong>
        {{
          entry.eventType === 'record.create'
            ? uiText('collaborationCreatedARecord')
            : uiText('collaborationChangedFields')
        }}:
        {{
          Object.keys(entry.changes)
            .map((key) => labels.field(objectKey, key))
            .join(', ')
        }}
        <time class="ml-2 text-sm text-muted">{{
          new Date(entry.createdAt).toLocaleString(labels.locale.value)
        }}</time>
      </RecordSectionSummary>
      <div v-for="(change, key) in entry.changes" :key="key" class="mt-4 grid gap-2">
        <strong>{{ labels.field(objectKey, String(key)) }}</strong>
        <div class="grid grid-cols-2 gap-4 text-sm">
          <div>
            <span class="block text-muted">{{ uiText('collaborationBefore') }}</span
            ><HistoryValue
              v-if="change.beforePresent"
              :field="definition(String(key))"
              :field-type="change.fieldType"
              :value="change.before"
              :object-key="objectKey"
            /><span v-else>{{ uiText('none') }}</span>
          </div>
          <div>
            <span class="block text-muted">{{ uiText('collaborationAfter') }}</span
            ><HistoryValue
              v-if="change.afterPresent"
              :field="definition(String(key))"
              :field-type="change.fieldType"
              :value="change.after"
              :object-key="objectKey"
            /><span v-else>{{ uiText('none') }}</span>
          </div>
        </div>
      </div>
    </details>
    <UButton
      v-if="!filterError && query.hasNextPage.value"
      variant="outline"
      color="neutral"
      :loading="query.isFetchingNextPage.value"
      @click="query.fetchNextPage()"
      >{{ uiText('collaboration50More') }}</UButton
    >
  </div>
</template>
