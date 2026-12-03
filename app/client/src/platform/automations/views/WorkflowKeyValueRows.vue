<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, inject, onBeforeUnmount, ref, watch } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import WorkflowValue from './WorkflowValue.vue';
import { httpEntriesError, type HttpFieldEntry } from '../application/http-fields';
import type { ReferenceOption } from '../application/reference-options';
import { workflowValidationAttemptKey } from '../application/workflow-validation';
const uiText = useUiText();
const props = defineProps<{
  modelValue: HttpFieldEntry[];
  sources: ReferenceOption[];
  headers?: boolean;
  addLabel?: string;
  label: string;
}>();
const emit = defineEmits<{ 'update:modelValue': [HttpFieldEntry[]]; invalid: [boolean] }>();
const ids = ref<string[]>([]);
const invalid = ref<Record<string, boolean>>({});
const validationAttempted = inject(workflowValidationAttemptKey, ref(false));
watch(
  () => props.modelValue.length,
  (length) => {
    while (ids.value.length < length) ids.value.push(crypto.randomUUID());
    for (const id of ids.value.splice(length)) {
      delete invalid.value[`${id}-key`];
      delete invalid.value[`${id}-value`];
    }
  },
  { immediate: true },
);
const entries = computed(() =>
  props.modelValue.map((row, index) => ({ row, id: ids.value[index]! })),
);
const error = computed(() => httpEntriesError(props.modelValue, props.headers ?? false));
watch(
  () => Boolean(error.value) || Object.values(invalid.value).some(Boolean),
  (value) => emit('invalid', value),
  { immediate: true },
);
onBeforeUnmount(() => emit('invalid', false));
function update(index: number, key: 'key' | 'value', value: unknown) {
  emit(
    'update:modelValue',
    props.modelValue.map((row, i) => (i === index ? { ...row, [key]: value } : row)),
  );
}
function setInvalid(id: string, key: 'key' | 'value', value: boolean) {
  if (ids.value.includes(id)) invalid.value[`${id}-${key}`] = value;
}
function remove(index: number) {
  const [id] = ids.value.splice(index, 1);
  delete invalid.value[`${id}-key`];
  delete invalid.value[`${id}-value`];
  emit(
    'update:modelValue',
    props.modelValue.filter((_row, i) => i !== index),
  );
}
</script>
<template>
  <section class="http-fields grid min-w-0 gap-2" :aria-label="label">
    <div
      v-for="(entry, index) in entries"
      :key="entry.id"
      class="http-field-row grid min-w-0 items-start gap-2"
    >
      <WorkflowValue
        class="http-field-key"
        :model-value="entry.row.key"
        :sources="sources"
        text-only
        hide-label
        :placeholder="uiText('key')"
        :label="uiText('automationsKeyValue1', index + 1)"
        @update:model-value="update(index, 'key', $event)"
        @invalid="setInvalid(entry.id, 'key', $event)"
      />
      <WorkflowValue
        class="http-field-value"
        :model-value="entry.row.value"
        :sources="sources"
        :text-only="headers"
        :structured="!headers"
        hide-label
        :placeholder="uiText('value')"
        :label="uiText('automationsValueValue1', index + 1)"
        @update:model-value="update(index, 'value', $event)"
        @invalid="setInvalid(entry.id, 'value', $event)"
      />
      <UButton
        class="http-field-remove"
        type="button"
        color="neutral"
        variant="ghost"
        icon="i-tabler-x"
        :aria-label="uiText('automationsDeleteFieldValue1', index + 1)"
        @click="remove(index)"
      />
    </div>
    <p v-if="validationAttempted && error" class="text-sm text-error" role="alert">{{ error }}</p>
    <UButton
      type="button"
      class="justify-self-start"
      color="neutral"
      variant="outline"
      icon="i-tabler-plus"
      :disabled="modelValue.length >= (headers ? 20 : 100)"
      @click="emit('update:modelValue', [...modelValue, { key: '', value: '' }])"
    >
      {{
        addLabel ?? (headers ? uiText('automationsAddHeader') : uiText('automationsAddBodyField'))
      }}
    </UButton>
  </section>
</template>
<style scoped>
.http-fields {
  container-type: inline-size;
}
.http-field-row {
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
}
</style>
