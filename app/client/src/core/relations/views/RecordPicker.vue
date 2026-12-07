<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UPopover from '@nuxt/ui/components/Popover.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import LocalSearch from '@core/ui/LocalSearch.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { RelationAddress, RecordReference } from '../contracts';
import { metadataPort, relationsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { recordTitle } from '@core/records/record-title';
import type { Filter } from '@core/records/contracts';
import AppIcon from '@core/ui/AppIcon.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import FieldSegmentButton from '@core/ui/FieldSegmentButton.vue';
import LoadingState from '@core/ui/LoadingState.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import EmptyState from '@core/ui/EmptyState.vue';
import PaginationBar from '@core/ui/PaginationBar.vue';
const uiText = useUiText();
const props = defineProps<{
  open: boolean;
  address: RelationAddress;
  busy?: boolean;
  addLabel?: string;
}>();
const emit = defineEmits<{
  'update:open': [value: boolean];
  choose: [reference: RecordReference];
}>();
const relations = requireInjection(relationsPort);
const metadata = requireInjection(metadataPort);
const labels = useLabels();
const target = ref(props.address.descriptor.relatedObjects[0] ?? '');
const offset = ref(0);
const text = ref('');
const search = ref('');

watch(
  () => props.open,
  () => {
    offset.value = 0;
    text.value = '';
    search.value = '';
    if (!props.address.descriptor.relatedObjects.includes(target.value))
      target.value = props.address.descriptor.relatedObjects[0] ?? '';
  },
);
watch(target, () => {
  offset.value = 0;
  text.value = '';
  search.value = '';
});

const definition = useQuery({
  queryKey: computed(() => ['metadata', 'object', target.value]),
  enabled: computed(() => props.open && Boolean(target.value)),
  queryFn: ({ signal }) => metadata.object(target.value, signal),
});
const titleField = computed(() => {
  const meta = definition.data.value;
  return meta?.fields.find(
    (field) => field.key === meta.titleField && field.filterOperators.includes('contains'),
  );
});
const filters = computed<Filter[]>(() =>
  titleField.value && search.value
    ? [{ field: titleField.value.key, op: 'contains', value: search.value }]
    : [],
);
const page = useQuery({
  queryKey: computed(() => [
    'records',
    'candidates',
    props.address,
    target.value,
    offset.value,
    filters.value,
  ]),
  enabled: computed(() => props.open && Boolean(definition.data.value)),
  queryFn: ({ signal }) =>
    relations.candidates(
      {
        ...props.address,
        relatedObject: target.value,
        query: {
          offset: offset.value,
          limit: 50,
          filters: filters.value,
          ...(titleField.value ? { sortField: titleField.value.key, sortDirection: 'asc' } : {}),
        },
      },
      signal,
    ),
});
function applySearch() {
  search.value = text.value.trim();
  offset.value = 0;
}
</script>

<template>
  <FieldSegments class="relation-picker" :class="{ 'relation-picker--compact': addLabel }">
    <span v-if="!addLabel" class="block truncate px-2.5 py-[5px] text-sm leading-5">
      {{ labels.t('choose') }}
    </span>
    <template #actions>
      <UPopover
        :open="open"
        :content="{ align: 'start', side: 'bottom', sideOffset: 5 }"
        @update:open="emit('update:open', $event)"
      >
        <FieldSegmentButton :label="addLabel ?? labels.t('choose')" :disabled="busy" />
        <template #content>
          <div
            class="w-96 max-w-[var(--reka-popper-available-width)] max-h-[var(--reka-popper-available-height)] space-y-3 overflow-auto p-3"
          >
            <USelect
              v-if="address.descriptor.relatedObjects.length > 1"
              v-model="target"
              :items="
                address.descriptor.relatedObjects.map((value) => ({
                  value,
                  label: labels.entity(value),
                }))
              "
              class="w-full"
            />
            <form v-if="titleField" class="flex gap-2" @submit.prevent="applySearch">
              <LocalSearch
                v-model="text"
                :placeholder="uiText('relationsSearchByName')"
                :applied="Boolean(search)"
                @clear="applySearch"
              >
                <UButton type="submit" :aria-label="labels.t('searchExact')">
                  <AppIcon name="search" :size="16" />
                </UButton>
              </LocalSearch>
            </form>
            <ErrorState
              v-if="page.error.value || definition.error.value"
              :error="page.error.value ?? definition.error.value"
              @retry="
                definition.refetch();
                page.refetch();
              "
            />
            <LoadingState v-else-if="page.isPending.value || definition.isPending.value" />
            <template v-else-if="page.data.value">
              <EmptyState v-if="!page.data.value.items.length" />
              <ul class="divide-y divide-default">
                <li v-for="record in page.data.value.items" :key="record.id">
                  <button
                    type="button"
                    :disabled="busy"
                    class="w-full rounded-md p-3 text-left hover:bg-elevated disabled:opacity-50"
                    @click="
                      emit('choose', {
                        objectKey: record.objectKey,
                        recordId: record.id,
                      })
                    "
                  >
                    <span class="block font-medium">{{
                      recordTitle(record, definition.data.value?.titleField)
                    }}</span>
                  </button>
                </li>
              </ul>
              <PaginationBar
                :offset="offset"
                :limit="50"
                :total="page.data.value.total"
                :busy="page.isFetching.value || busy"
                @change="offset = $event"
              />
            </template>
          </div>
        </template>
      </UPopover>
    </template>
  </FieldSegments>
</template>

<style scoped>
.relation-picker--compact {
  --field-segments-action-width: 24px;
  --field-segments-action-height: 22px;
  width: auto;
  border-radius: var(--radius-sm);
}
.relation-picker--compact :deep(.field-segments__value) {
  display: none;
}
</style>
