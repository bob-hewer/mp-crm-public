<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { createReusableTemplate, useElementSize } from '@vueuse/core';
import UButton from '@nuxt/ui/components/Button.vue';
import UCard from '@nuxt/ui/components/Card.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import UTable, { type TableColumn } from '@nuxt/ui/components/Table.vue';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { useLabels } from '@core/i18n/use-labels';
import type { DraftEntry } from '@core/forms/record-draft';
import HumanFieldInput from './HumanFieldInput.vue';
import type { HumanField } from '../application/human-tasks-api';
import { humanText } from '../application/human-field';

const props = defineProps<{
  field: HumanField;
  modelValue: unknown;
  disabled?: boolean;
  requiredError?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [unknown]; invalid: [boolean] }>();
const labels = useLabels();
const { t } = labels;
const mobile = useMobileLayout();
const container = ref<HTMLElement>();
const { width } = useElementSize(container);
const fields = computed(() => props.field.columns ?? []);
const minTableWidth = computed(() => 192 * fields.value.length + 96);
const narrow = computed(() => mobile.value || width.value < minTableWidth.value);
const label = computed(() => humanText(props.field.label, props.field.labelKey, t));
const values = computed<Record<string, unknown>[]>(() =>
  Array.isArray(props.modelValue) ? props.modelValue : [],
);

type RowDraft = {
  id: string;
  entries: Record<string, DraftEntry | undefined>;
  errors: Record<string, string | undefined>;
  invalid: Record<string, boolean>;
};
type CollectionRow = {
  values: Record<string, unknown>;
  draft: RowDraft;
};
let sequence = 0;
function rowDraft(): RowDraft {
  return { id: String(sequence++), entries: {}, errors: {}, invalid: {} };
}
const drafts = ref(values.value.map(() => rowDraft()));
const rows = computed<CollectionRow[]>(() =>
  drafts.value.flatMap((draft, index) => {
    const row = values.value[index];
    return row ? [{ values: row, draft }] : [];
  }),
);
watch(
  () => values.value.length,
  (length) => {
    while (drafts.value.length < length) drafts.value.push(rowDraft());
    if (drafts.value.length > length) drafts.value.splice(length);
    report();
  },
  { flush: 'sync' },
);
const [DefineCell, ReuseCell] = createReusableTemplate<{
  row: CollectionRow;
  field: HumanField;
  hideLabel?: boolean;
}>();
function fieldLabel(field: HumanField) {
  return field.labelObject
    ? labels.field(field.labelObject, field.key)
    : humanText(field.label, field.labelKey, t);
}
const columns = computed<TableColumn<CollectionRow>[]>(() => [
  ...fields.value.map((field) => ({
    id: 'value_' + field.key,
    header: fieldLabel(field) + (field.required ? ' *' : ''),
  })),
  { id: 'actions', header: '', meta: { class: { th: 'w-36', td: 'text-end' } } },
]);
function missing(field: HumanField, value: unknown) {
  return (
    props.requiredError &&
    field.required &&
    (value == null || value === '' || (Array.isArray(value) && !value.length))
  );
}
function report() {
  emit(
    'invalid',
    drafts.value.some((row) => Object.values(row.invalid).some(Boolean)),
  );
}
function invalid(row: CollectionRow, key: string, value: boolean) {
  row.draft.invalid[key] = value;
  report();
}
function append() {
  emit('update:modelValue', [...values.value, {}]);
}
function remove(row: CollectionRow) {
  const index = drafts.value.indexOf(row.draft);
  if (index < 0) return;
  drafts.value.splice(index, 1);
  report();
  emit(
    'update:modelValue',
    values.value.filter((_, position) => position !== index),
  );
}
function update(row: CollectionRow, key: string, value: unknown) {
  const index = drafts.value.indexOf(row.draft);
  if (index < 0) return;
  emit(
    'update:modelValue',
    values.value.map((current, position) =>
      position === index ? { ...current, [key]: value } : current,
    ),
  );
}
</script>

<template>
  <DefineCell v-slot="{ row, field: column, hideLabel }">
    <HumanFieldInput
      v-model:draft="row.draft.entries[column.key]"
      v-model:draft-error="row.draft.errors[column.key]"
      :field="column"
      :model-value="row.values[column.key]"
      :hide-label="hideLabel"
      :disabled="disabled"
      :required-error="missing(column, row.values[column.key])"
      @update:model-value="update(row, column.key, $event)"
      @invalid="invalid(row, column.key, $event)"
    />
  </DefineCell>
  <UFormField :label="label" :required="field.required" size="sm">
    <div ref="container" class="grid min-w-0 gap-2">
      <template v-if="narrow">
        <UCard v-for="row in rows" :key="row.draft.id" data-collection-card>
          <div class="grid gap-3">
            <ReuseCell v-for="column in fields" :key="column.key" :row="row" :field="column" />
          </div>
          <template #footer>
            <UButton
              size="sm"
              color="neutral"
              variant="link"
              :disabled="disabled"
              @click="remove(row)"
            >
              {{ t('humanRemoveRow') }}
            </UButton>
          </template>
        </UCard>
      </template>
      <UTable
        v-else-if="rows.length"
        :data="rows"
        :columns="columns"
        :get-row-id="(row) => row.draft.id"
        :caption="label"
        :ui="{ base: 'table-fixed', td: 'align-top whitespace-normal' }"
      >
        <template
          v-for="column in fields"
          :key="column.key"
          #[`value_${column.key}-cell`]="{ row }"
        >
          <ReuseCell :row="row.original" :field="column" hide-label />
        </template>
        <template #actions-cell="{ row }">
          <UButton
            size="sm"
            color="neutral"
            variant="link"
            :disabled="disabled"
            @click="remove(row.original)"
          >
            {{ t('humanRemoveRow') }}
          </UButton>
        </template>
      </UTable>
      <p
        v-if="requiredError && !rows.length && field.required"
        class="text-sm text-error"
        role="alert"
      >
        {{ t('required') }}
      </p>
      <UButton
        size="sm"
        color="neutral"
        variant="outline"
        class="justify-self-start"
        :disabled="disabled"
        @click="append"
      >
        {{ t('humanAddRow') }}
      </UButton>
    </div>
  </UFormField>
</template>
