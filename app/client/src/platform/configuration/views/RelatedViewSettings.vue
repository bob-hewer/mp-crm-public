<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { RelationView } from '@core/layouts/widget-contracts';
import { useObject } from '@core/records/use-record-queries';
import { useLabels } from '@core/i18n/use-labels';
import { configuredTableColumns } from '@core/records/record-schedule';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    objectKey: string;
    modelValue: RelationView;
    showFilters?: boolean;
    mode?: 'all' | 'settings' | 'tableFields' | 'cardFields';
  }>(),
  { showFilters: true, mode: 'all' },
);
const emit = defineEmits<{ 'update:modelValue': [value: RelationView] }>();
const showSettings = computed(() => props.mode === 'all' || props.mode === 'settings');
const objectKey = computed(() => props.objectKey);
const metadata = useObject(objectKey);
const labels = useLabels();
const fields = computed(
  () =>
    metadata.data.value?.fields
      .filter((field) => field.presentation.list)
      .map((field) => ({ value: field.key, label: labels.field(props.objectKey, field.key) })) ??
    [],
);
const selectedTableFields = computed(() => {
  const descriptor = metadata.data.value;
  const keys = props.modelValue.columns ?? descriptor?.fields.map((field) => field.key) ?? [];
  return descriptor ? configuredTableColumns(descriptor, keys) : [];
});
const sortableFields = computed(() =>
  fields.value.filter(
    (item) => metadata.data.value?.fields.find((field) => field.key === item.value)?.sortable,
  ),
);
const cardFields = computed(() =>
  fields.value.filter(
    (item) =>
      !['relation', 'relation_many'].includes(
        metadata.data.value?.fields.find((field) => field.key === item.value)?.type ?? '',
      ),
  ),
);
function patch(value: Partial<RelationView>) {
  emit('update:modelValue', { ...props.modelValue, ...value });
}
function clearSort() {
  const next = { ...props.modelValue };
  delete next.sort;
  emit('update:modelValue', next);
}
function sortField(value: unknown) {
  if (typeof value !== 'string' || !value) return clearSort();
  patch({ sort: { field: value, direction: props.modelValue.sort?.direction ?? 'asc' } });
}
function toggle(view: RelationView['views'][number], checked: boolean | 'indeterminate') {
  const views =
    checked === true
      ? [...props.modelValue.views, view]
      : props.modelValue.views.filter((item) => item !== view);
  if (views.length) patch({ views: [...new Set(views)] });
}
</script>
<template>
  <div class="grid gap-3 min-w-0 w-full">
    <template v-if="showSettings">
      <FilterBuilder
        v-if="showFilters && metadata.data.value"
        embedded
        :metadata="metadata.data.value"
        :model-value="modelValue.filters ?? []"
        :label="uiText('relationAdditionalFilters')"
        @update:model-value="patch({ filters: $event })"
      />
      <p v-if="showFilters" class="text-sm font-medium">{{ uiText('views') }}</p>
      <UCheckbox
        :label="uiText('table')"
        :model-value="modelValue.views.includes('table')"
        @update:model-value="toggle('table', $event)"
      />
      <UCheckbox
        :label="uiText('kanban')"
        :disabled="!metadata.data.value?.ui.recordViews.kanban.enabled"
        :model-value="modelValue.views.includes('kanban')"
        @update:model-value="toggle('kanban', $event)"
      />
      <UCheckbox
        :label="uiText('calendar')"
        :disabled="!metadata.data.value?.ui.recordViews.calendar.enabled"
        :model-value="modelValue.views.includes('calendar')"
        @update:model-value="toggle('calendar', $event)"
      />
      <UCheckbox
        :label="uiText('settingsAddButton')"
        :model-value="modelValue.allowAdd ?? true"
        @update:model-value="patch({ allowAdd: $event === true })"
      />
    </template>
    <section
      v-if="metadata.data.value && (mode === 'all' || mode === 'tableFields')"
      class="grid gap-1 min-w-0"
    >
      <h3 class="text-sm">{{ uiText('settingsTableFields') }}</h3>
      <DisplayFieldsPicker
        table
        include-rich-text
        with-related
        :metadata="metadata.data.value"
        :model-value="selectedTableFields"
        @update:model-value="patch({ columns: $event })"
      />
    </section>
    <section
      v-if="metadata.data.value && (mode === 'all' || mode === 'cardFields')"
      class="grid gap-1 min-w-0"
    >
      <h3 class="text-sm">{{ uiText('settingsCardFields') }}</h3>
      <DisplayFieldsPicker
        cards
        with-related
        :metadata="metadata.data.value"
        :model-value="modelValue.cardFields ?? cardFields.slice(0, 5).map((item) => item.value)"
        @update:model-value="patch({ cardFields: $event })"
      />
    </section>
    <div v-if="showSettings" class="grid min-w-0 gap-1">
      <UFormField size="md" :label="uiText('sort')">
        <USelect
          :items="sortableFields"
          :key="modelValue.sort?.field ?? '__default'"
          :model-value="modelValue.sort?.field"
          class="min-w-0 w-full"
          :ui="{ base: 'min-w-0 w-full', value: 'truncate min-w-0' }"
          :placeholder="uiText('default')"
          @update:model-value="sortField"
        />
      </UFormField>
      <UButton
        v-if="modelValue.sort"
        size="md"
        variant="ghost"
        color="neutral"
        @click="clearSort"
        >{{ uiText('settingsResetSorting') }}</UButton
      >
      <USelect
        v-if="modelValue.sort"
        size="md"
        :aria-label="uiText('order')"
        class="min-w-0 w-full"
        :model-value="modelValue.sort.direction"
        :items="[
          { value: 'asc', label: uiText('ascending') },
          { value: 'desc', label: uiText('descending') },
        ]"
        @update:model-value="
          patch({
            sort: { field: modelValue.sort!.field, direction: $event === 'desc' ? 'desc' : 'asc' },
          })
        "
      />
    </div>
  </div>
</template>
