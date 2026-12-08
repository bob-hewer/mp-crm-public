<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { computed, ref } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import { useRecordValidation } from '@core/forms/record-validation';
import { FieldInputError } from '@core/fields/contracts';
import { booleanNullable } from '@core/fields/handlers/boolean-handler';
import { inputEntry, type DraftEntry } from '@core/forms/record-draft';
import { useLabels } from '@core/i18n/use-labels';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import { relationReferences, relationValue } from '@core/relations/relation-values';
import RelationInput from '@core/relations/views/RelationInput.vue';
import { requireInjection } from '@core/runtime/injection';
import { fieldsPort } from '@core/runtime/ports';
import { bulkEditableFields, bulkFieldValue, canClearBulkField } from '../bulk-edit-fields';
import type { RecordValues } from '../contracts';
const uiText = useUiText();

const props = defineProps<{
  metadata: ObjectDescriptor;
  visibleFields: string[];
  ownerField?: string;
  mode: 'edit' | 'owner';
  busy: boolean;
}>();
const emit = defineEmits<{
  cancel: [];
  submit: [values: RecordValues, skipAutomations: boolean];
}>();
type Action = 'keep' | 'change' | 'clear';
const labels = useLabels();
const validation = useRecordValidation(() => props.metadata.key);
const skipAutomations = ref(false);
const registry = requireInjection(fieldsPort);
const editable = computed(() => bulkEditableFields(props.metadata));
const ownerOnly = ref(props.mode === 'owner');
const added = ref<string[]>([]);
const actions = ref<Record<string, Action>>({});
const entries = ref<Record<string, DraftEntry>>({});
if (ownerOnly.value && props.ownerField) {
  actions.value[props.ownerField] = 'change';
  added.value.push(props.ownerField);
}
const rows = computed(() => {
  const keys = ownerOnly.value ? [props.ownerField] : [...props.visibleFields, ...added.value];
  return [...new Set(keys)].flatMap((key) => editable.value.filter((field) => field.key === key));
});
const remaining = computed(() =>
  editable.value
    .filter((field) => !rows.value.includes(field))
    .map((field) => ({ label: name(field), value: field.key })),
);
function name(field: FieldDescriptor) {
  return labels.field(props.metadata.key, field.key);
}
function choices(field: FieldDescriptor) {
  return [
    { value: 'keep', label: translateUi('recordsSaveValue') },
    { value: 'change', label: translateUi('change') },
    ...(canClearBulkField(field) ? [{ value: 'clear', label: translateUi('clear') }] : []),
  ];
}
function relation(key: string) {
  return props.metadata.relations.find((item) => item.field === key);
}
function selectRelation(key: string, selection: unknown) {
  const descriptor = relation(key)!;
  const value = relationValue(relationReferences(selection, descriptor), descriptor);
  entries.value[key] = { state: 'value', input: JSON.stringify(value) };
}
function entry(field: FieldDescriptor): DraftEntry {
  return (
    entries.value[field.key] ??
    inputEntry(
      field,
      field.resultType === 'boolean' && !booleanNullable(field) ? false : undefined,
      registry,
      labels.timeZone.value,
      labels.locale.value,
    )
  );
}
const result = computed(() => {
  const values: RecordValues = {};
  const errors: Record<string, string> = {};
  for (const field of rows.value) {
    const action = actions.value[field.key] ?? 'keep';
    if (action === 'keep') continue;
    try {
      values[field.key] = bulkFieldValue(
        field,
        action,
        entry(field),
        registry,
        labels.timeZone.value,
        labels.locale.value,
      );
    } catch (error) {
      errors[field.key] = labels.t(error instanceof FieldInputError ? error.key : 'invalidValue');
    }
  }
  return { values, errors };
});
const ready = computed(
  () =>
    !props.busy &&
    (Object.keys(result.value.values).length > 0 ||
      Object.keys(result.value.errors).some((field) => Object.hasOwn(entries.value, field))),
);
function submit() {
  if (!ready.value) return;
  validation.clear();
  const issues = Object.entries(result.value.errors).map(([field, text]) => ({ field, text }));
  if (issues.length) validation.show(issues);
  else emit('submit', result.value.values, skipAutomations.value);
}
function reportError(error: unknown) {
  if (!validation.report(error)) return false;
  const keys = Object.keys(validation.issues).filter((key) =>
    editable.value.some((field) => field.key === key),
  );
  if (keys.some((key) => key !== props.ownerField)) ownerOnly.value = false;
  added.value = [...new Set([...added.value, ...keys])];
  return true;
}
defineExpose({ reportError });
function reset() {
  validation.clear();
  actions.value = {};
  entries.value = {};
  added.value = [];
}
</script>

<template>
  <UModal
    open
    :title="ownerOnly ? uiText('recordsChangeAssignee') : uiText('recordsBulkEdit')"
    :dismissible="!busy"
    :close="!busy"
    :ui="{ content: ownerOnly ? 'sm:max-w-lg' : 'sm:max-w-4xl' }"
    @update:open="!$event && !busy && emit('cancel')"
  >
    <template #body>
      <div class="space-y-4 [--field-control-height:32px]">
        <div
          v-for="field in rows"
          :key="field.key"
          class="grid items-start gap-2"
          :class="
            ownerOnly ? '' : 'sm:grid-cols-[minmax(8rem,1fr)_minmax(10rem,0.9fr)_minmax(12rem,2fr)]'
          "
        >
          <span class="break-words text-sm font-medium sm:pt-1.5">{{ name(field) }}</span>
          <USelect
            v-if="!ownerOnly"
            :aria-label="uiText('recordsActionForField') + name(field) + '»'"
            v-bind="validation.control(field.key)"
            :model-value="actions[field.key] ?? 'keep'"
            :items="choices(field)"
            :disabled="busy"
            @update:model-value="actions[field.key] = $event as Action"
          />
          <div v-if="actions[field.key] === 'change'" class="min-w-0">
            <RelationInput
              size="sm"
              v-if="relation(field.key)"
              :metadata="metadata"
              :relation="relation(field.key)!"
              :field="field"
              :invalid="
                Boolean(
                  validation.issues[field.key] || (entries[field.key] && result.errors[field.key]),
                )
              "
              selection-only
              :disabled="busy"
              :model-value="JSON.parse(String(entry(field).input))"
              :control-draft="entry(field).controls"
              @update:model-value="selectRelation(field.key, $event)"
              @pending="entries[field.key] = { ...entry(field), controls: $event }"
            />
            <FieldEditor
              size="sm"
              v-else
              :field="field"
              :label="name(field)"
              :entry="entry(field)"
              :error="
                validation.issues[field.key] || (entries[field.key] && result.errors[field.key])
              "
              hide-label
              :object-key="metadata.key"
              :model-revision="metadata.modelRevision"
              :disabled="busy"
              @change="entries[field.key] = $event"
            />
          </div>
        </div>
        <div v-if="!ownerOnly" class="flex flex-wrap gap-2">
          <USelectMenu
            v-if="remaining.length"
            :model-value="undefined"
            :items="remaining"
            value-key="value"
            :aria-label="uiText('addField')"
            :placeholder="uiText('addField')"
            :disabled="busy"
            @update:model-value="$event && added.push($event)"
          />
          <UButton color="neutral" variant="ghost" :disabled="busy" @click="reset">{{
            uiText('recordsRestoreDefaultFields')
          }}</UButton>
        </div>
        <UCheckbox
          v-model="skipAutomations"
          :label="labels.t('skipAutomations')"
          :disabled="busy"
        />
      </div>
    </template>
    <template #footer
      ><div class="flex w-full flex-wrap justify-end gap-2">
        <UButton
          v-if="ownerOnly"
          color="neutral"
          variant="ghost"
          class="mr-auto"
          :disabled="busy"
          @click="ownerOnly = false"
          >{{ uiText('recordsEditAllFields') }}</UButton
        >
        <UButton color="neutral" variant="outline" :disabled="busy" @click="emit('cancel')">{{
          uiText('cancel')
        }}</UButton>
        <UButton :disabled="!ready" :loading="busy" @click="submit">{{
          uiText('refresh')
        }}</UButton>
      </div></template
    >
  </UModal>
</template>
