<script setup lang="ts">
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { useMobileLayout } from '@core/layouts/use-mobile-layout';
import { useLabels } from '@core/i18n/use-labels';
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
const { t } = useLabels();
const mobile = useMobileLayout();
const rows = computed<Record<string, unknown>[]>(() =>
  Array.isArray(props.modelValue) ? props.modelValue : [],
);
let sequence = 0;
const ids = ref<number[]>(rows.value.map(() => sequence++));
const errors = ref<Record<number, Record<string, boolean>>>({});
function emptyList(value: unknown) {
  return Array.isArray(value) && !value.length;
}
function report() {
  emit(
    'invalid',
    Object.values(errors.value).some((row) => Object.values(row).some(Boolean)),
  );
}
function invalid(id: number, key: string, value: boolean) {
  errors.value[id] = { ...errors.value[id], [key]: value };
  report();
}
function append() {
  ids.value.push(sequence++);
  emit('update:modelValue', [...rows.value, {}]);
}
function remove(index: number) {
  const id = ids.value.splice(index, 1)[0];
  if (id !== undefined) delete errors.value[id];
  report();
  emit(
    'update:modelValue',
    rows.value.filter((_, i) => i !== index),
  );
}
function update(index: number, key: string, value: unknown) {
  emit(
    'update:modelValue',
    rows.value.map((row, i) => (i === index ? { ...row, [key]: value } : row)),
  );
}
</script>
<template>
  <fieldset
    class="space-y-2 collection"
    :class="{ 'collection--mobile': mobile }"
    :style="{
      '--columns': field.columns?.length ?? 1,
      '--medium': Math.min(2, field.columns?.length ?? 1),
      '--large': field.columns?.length === 3 ? 3 : Math.min(2, field.columns?.length ?? 1),
    }"
  >
    <legend class="text-sm">
      {{ humanText(field.label, field.labelKey, t) }}{{ field.required ? ' *' : '' }}
    </legend>
    <div v-for="(row, i) in rows" :key="ids[i]" class="rounded-md border border-default p-2">
      <div class="cells">
        <div v-for="column in field.columns" :key="column.key" class="min-w-0">
          <HumanFieldInput
            :field="column"
            :model-value="row[column.key]"
            :disabled="disabled"
            :required-error="
              requiredError &&
              column.required &&
              (row[column.key] == null || row[column.key] === '' || emptyList(row[column.key]))
            "
            @update:model-value="update(i, column.key, $event)"
            @invalid="invalid(ids[i]!, column.key, $event)"
          />
        </div>
      </div>
      <UButton size="xs" color="neutral" variant="link" :disabled="disabled" @click="remove(i)">{{
        t('humanRemoveRow')
      }}</UButton>
    </div>
    <p
      v-if="requiredError && !rows.length && field.required"
      class="text-sm text-error"
      role="alert"
    >
      {{ t('required') }}
    </p>
    <UButton size="sm" color="neutral" variant="outline" :disabled="disabled" @click="append">{{
      t('humanAddRow')
    }}</UButton>
  </fieldset>
</template>
<style scoped>
.collection {
  container-type: inline-size;
}
.cells {
  display: grid;
  grid-template-columns: minmax(0, 20rem);
  align-items: start;
  gap: 0.5rem;
}
@container (min-width: 39rem) {
  .cells {
    grid-template-columns: repeat(var(--medium), minmax(0, 20rem));
  }
}
@container (min-width: 58rem) {
  .cells {
    grid-template-columns: repeat(var(--large), minmax(0, 20rem));
  }
}
@container (min-width: 78rem) {
  .cells {
    grid-template-columns: repeat(var(--columns), minmax(0, 20rem));
  }
}
.collection--mobile .cells {
  grid-template-columns: minmax(0, 1fr);
}
</style>
