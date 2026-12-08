<script setup lang="ts">
import FieldTheme from '@core/fields/FieldTheme.vue';
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue';
import { useQuery } from '@tanstack/vue-query';
import UButton from '@nuxt/ui/components/Button.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import type { RelationAddress, RecordReference } from '../contracts';
import { metadataPort, relationsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import { recordTitle } from '@core/records/record-title';
import type { Filter } from '@core/records/contracts';
import ErrorState from '@core/ui/ErrorState.vue';
import type { RecordSearchOption } from '@core/ui/record-picker';
import RecordSearchMenu from '@core/ui/RecordSearchMenu.vue';
import RecordSearchPopover from '@core/ui/RecordSearchPopover.vue';

defineOptions({ inheritAttrs: false });
const props = withDefaults(
  defineProps<{
    open: boolean;
    address: RelationAddress;
    busy?: boolean;
    addLabel?: string;
    size?: 'sm' | 'md';
  }>(),
  { size: 'sm' },
);
const emit = defineEmits<{
  'update:open': [value: boolean];
  choose: [reference: RecordReference];
}>();
const relations = requireInjection(relationsPort);
const metadata = requireInjection(metadataPort);
const labels = useLabels();
const target = ref(props.address.descriptor.relatedObjects[0] ?? '');
const targetOptions = computed(() =>
  props.address.descriptor.relatedObjects.map((value) => ({ value, label: labels.entity(value) })),
);
const quickOpen = ref(false);
const group = ref<InstanceType<typeof UFieldGroup>>();
const menu = ref<InstanceType<typeof RecordSearchMenu>>();
const reference = computed<HTMLElement | undefined>(() => group.value?.$el);
const offset = ref(0);
const text = ref('');
const search = ref('');
const limit = 50;
let delay: ReturnType<typeof setTimeout> | undefined;

watch(
  () => props.open,
  (open) => {
    if (!open) return;
    quickOpen.value = false;
    offset.value = 0;
    if (!props.address.descriptor.relatedObjects.includes(target.value))
      target.value = props.address.descriptor.relatedObjects[0] ?? '';
  },
);
watch(target, () => {
  offset.value = 0;
  text.value = '';
  search.value = '';
});
watch(text, (value) => {
  clearTimeout(delay);
  delay = setTimeout(() => {
    search.value = value.trim();
    offset.value = 0;
  }, 180);
});
onBeforeUnmount(() => clearTimeout(delay));

const definition = useQuery({
  queryKey: computed(() => ['metadata', 'object', target.value]),
  enabled: computed(() => (props.open || quickOpen.value) && Boolean(target.value)),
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
  enabled: computed(() => (props.open || quickOpen.value) && Boolean(definition.data.value)),
  queryFn: ({ signal }) =>
    relations.candidates(
      {
        ...props.address,
        relatedObject: target.value,
        query: {
          offset: offset.value,
          limit,
          filters: filters.value,
          ...(titleField.value ? { sortField: titleField.value.key, sortDirection: 'asc' } : {}),
        },
      },
      signal,
    ),
});
const loading = computed(
  () => text.value.trim() !== search.value || definition.isPending.value || page.isFetching.value,
);
const error = computed(() => page.error.value ?? definition.error.value);
const records = computed(
  () =>
    new Map(
      (page.data.value?.items ?? []).map((record) => [`${record.objectKey}:${record.id}`, record]),
    ),
);
const items = computed<RecordSearchOption[]>(() =>
  [...records.value].map(([id, record]) => ({
    id,
    label: recordTitle(record, definition.data.value?.titleField),
    disabled: props.busy,
  })),
);
function choose(id: string) {
  const record = records.value.get(id);
  if (props.busy || !record) return;
  emit('choose', { objectKey: record.objectKey, recordId: record.id });
  emit('update:open', false);
  quickOpen.value = false;
  text.value = '';
  void nextTick(() => menu.value?.focus());
}
function retry() {
  if (definition.error.value) void definition.refetch();
  else void page.refetch();
}
</script>

<template>
  <FieldTheme :size="size">
    <UFieldGroup
      v-bind="$attrs"
      ref="group"
      :size="size"
      :class="addLabel ? undefined : 'w-full items-stretch'"
    >
      <USelectMenu
        v-if="!addLabel && targetOptions.length > 1"
        v-model="target"
        :items="targetOptions"
        value-key="value"
        :size="size"
        :search-input="false"
        :aria-label="labels.t('object')"
      />
      <RecordSearchMenu
        v-if="!addLabel"
        ref="menu"
        v-model:search-term="text"
        :open="quickOpen && !open"
        :items="items"
        :size="size"
        :loading="quickOpen && loading"
        :disabled="busy"
        :placeholder="labels.t('choose')"
        :aria-label="labels.t('choose')"
        class="min-w-0 flex-1"
        @update:open="quickOpen = $event && !open"
        @update:model-value="(value) => value && !Array.isArray(value) && choose(value.id)"
      >
        <template v-if="error" #content-top>
          <ErrorState :error="error" @retry="retry" />
        </template>
      </RecordSearchMenu>
      <UButton
        type="button"
        color="neutral"
        :variant="addLabel ? 'ghost' : 'outline'"
        :size="size"
        square
        class="shrink-0 self-stretch"
        icon="i-tabler-list-search"
        :aria-label="addLabel ?? labels.t('choose')"
        :disabled="busy"
        aria-haspopup="dialog"
        :aria-expanded="open"
        @click="emit('update:open', !open)"
      />
    </UFieldGroup>
    <RecordSearchPopover
      :open="open"
      v-model:search-term="text"
      :reference="reference"
      :size="size"
      :label="addLabel ?? labels.t('choose')"
      :items="items"
      :loading="loading"
      :disabled="busy"
      :error="error"
      :offset="offset"
      :limit="limit"
      :total="page.data.value?.total ?? 0"
      @update:open="emit('update:open', $event)"
      @choose="choose"
      @retry="retry"
      @page="offset = $event"
    >
      <template v-if="targetOptions.length > 1" #tools>
        <USelectMenu
          v-model="target"
          :items="targetOptions"
          value-key="value"
          :size="size"
          :search-input="false"
          :ui="{ content: 'z-60' }"
          :aria-label="labels.t('object')"
        />
      </template>
    </RecordSearchPopover>
  </FieldTheme>
</template>
