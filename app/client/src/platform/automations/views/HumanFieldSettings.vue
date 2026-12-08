<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { useUiText } from '@core/i18n/ui-text';
import USelect from '@nuxt/ui/components/Select.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import EnumOptionsEditor from '@core/fields/EnumOptionsEditor.vue';
import { onBeforeUnmount, reactive, watch } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import type { ObjectDescriptor } from '@core/metadata/contracts';
import type { AuthoredHumanField } from '../application/human-tasks-api';
import { humanKinds } from '../application/human-field';
import type { ReferenceOption } from '../application/reference-options';
import WorkflowValue from './WorkflowValue.vue';
const uiText = useUiText();
const props = defineProps<{
  field: AuthoredHumanField;
  index: number;
  objects: ObjectDescriptor[];
  sources: ReferenceOption[];
  allowCollection?: boolean;
}>();
const emit = defineEmits<{ change: [AuthoredHumanField]; remove: []; invalid: [boolean] }>();
const labels = useLabels();
const errors = reactive<Record<string, boolean>>({});
watch(
  () => Object.values(errors).some(Boolean),
  (invalid) => emit('invalid', invalid),
);
onBeforeUnmount(() => emit('invalid', false));
function change(key: string, value: unknown) {
  emit('change', { ...props.field, [key]: value });
}
function newColumn(index: number) {
  return {
    key: 'column_' + index,
    label: labels.t('humanColumn') + ' ' + index,
    kind: 'short_text' as const,
    required: true,
    config: {},
    allowedObjects: [],
    options: [],
  };
}
function addColumn() {
  const columns = props.field.columns ?? [];
  let i = 1;
  while (columns.some((col) => col.key === 'column_' + i)) i++;
  change('columns', [...columns, newColumn(i)]);
}
function changeKind(value: AuthoredHumanField['kind']) {
  emit('change', {
    ...props.field,
    kind: value,
    options: [],
    config: {},
    allowedObjects: [],
    columns: value === 'collection' ? [newColumn(1)] : undefined,
  });
}
</script>
<template>
  <fieldset class="human-field-settings min-w-0 rounded border border-default p-3">
    <div class="human-setting-fields">
      <WorkflowValue
        v-for="(label, name) in { key: uiText('fieldKey'), label: uiText('automationsLabel') }"
        :key="name"
        :model-value="field[name]"
        :sources="sources"
        :label="label"
        literal-default=""
        text-only
        @update:model-value="change(name, $event)"
        @invalid="errors[name] = $event"
      >
        <template #literal="{ value, update }">
          <UInput
            :aria-label="label"
            :model-value="String(value ?? '')"
            variant="none"
            class="w-full"
            @update:model-value="update(String($event))"
          />
        </template>
      </WorkflowValue>
      <UFormField :label="uiText('type')">
        <USelect
          :model-value="field.kind"
          :items="[
            ...(allowCollection
              ? [{ value: 'collection' as const, label: labels.t('humanCollection') }]
              : []),
            ...humanKinds().map(([value, label]) => ({ value, label })),
            ...(['text', 'number', 'choice'].includes(field.kind)
              ? [{ value: field.kind, label: field.kind }]
              : []),
          ]"
          :aria-label="uiText('automationsAssignmentFieldTypeValue1', index + 1)"
          @update:model-value="changeKind($event)"
        />
      </UFormField>
      <UFormField v-if="field.kind === 'choice'" :label="uiText('automationsOptionsOnePerLine')">
        <UTextarea
          :model-value="field.options.join('\n')"
          @update:model-value="change('options', String($event).split('\n').filter(Boolean))"
        />
      </UFormField>
      <EnumOptionsEditor
        v-else-if="['enum', 'multi_enum'].includes(field.kind)"
        :config="field.config"
        :show-custom-options="false"
        @change="change('config', $event)"
      />
      <UFormField
        v-if="['relation', 'relation_many'].includes(field.kind)"
        :label="uiText('automationsObjectsAvailableForRecordSelection')"
      >
        <USelectMenu
          :ui="{ content: 'z-50' }"
          :model-value="field.allowedObjects"
          :items="
            objects
              .filter((item) => item.persistence === 'physical')
              .map((item) => ({ value: item.key, label: labels.entity(item.key) }))
          "
          multiple
          value-key="value"
          :aria-label="uiText('automationsAllowedObjects')"
          @update:model-value="change('allowedObjects', $event)"
        />
      </UFormField>
    </div>
    <div v-if="field.kind === 'collection'" class="human-column-settings">
      <HumanFieldSettings
        v-for="(column, i) in field.columns"
        :key="i"
        :field="column"
        :index="i"
        :objects="objects"
        :sources="sources"
        @invalid="errors[`column:${i}`] = $event"
        @change="
          change(
            'columns',
            field.columns?.map((item, n) => (n === i ? $event : item)),
          )
        "
        @remove="
          change(
            'columns',
            field.columns?.filter((_, n) => n !== i),
          )
        "
      />
      <UButton
        v-if="(field.columns?.length ?? 0) < 4"
        type="button"
        color="neutral"
        variant="outline"
        @click="addColumn"
        >{{ labels.t('humanAddColumn') }}</UButton
      >
    </div>
    <div class="flex flex-wrap items-center justify-between gap-2">
      <UCheckbox
        :model-value="field.required"
        :label="uiText('requiredField')"
        @update:model-value="change('required', $event === true)"
      />
      <UButton color="error" variant="link" size="xs" @click="emit('remove')">
        {{ uiText('automationsDeleteField') }}
      </UButton>
    </div>
  </fieldset>
</template>

<style scoped>
.human-field-settings {
  display: grid;
  align-content: start;
  gap: 0.75rem;
}
.human-setting-fields,
.human-column-settings {
  display: grid;
  gap: 0.75rem;
  align-items: start;
  grid-template-columns: repeat(auto-fit, min(100%, var(--settings-field-width)));
}
.human-setting-fields > label {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-content: start;
  gap: 0.25rem;
  min-width: 0;
  font-size: 0.875rem;
}
.human-setting-fields > label > :deep(:is([data-slot='root'], [role='combobox'])) {
  width: 100%;
  min-width: 0;
}
.human-setting-fields :deep(input:not([type='checkbox'])),
.human-setting-fields :deep(button[role='combobox']) {
  min-height: 2rem;
}
.human-column-settings > button {
  grid-column: 1/-1;
  justify-self: start;
}
</style>
