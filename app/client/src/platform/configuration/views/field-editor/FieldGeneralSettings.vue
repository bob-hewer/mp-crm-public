<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import FieldIdentityInputs from '@core/fields/FieldIdentityInputs.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { computed } from 'vue';
import { isGeneratedField } from '@core/fields/generated-field';

import { useFieldEditorContext } from '../../application/field-editor-context';
import { booleanNullable } from '@core/fields/handlers/boolean-handler';

const model = useFieldEditorContext();
const generated = computed(() => isGeneratedField(model.field.value.type));
const typeOrder = [
  'short_text',
  'string_array',
  'long_text',
  'rich_text',
  'uuid',
  'auto_number',
  'expression',
  'url',
  'multi_url',
  'email',
  'multi_email',
  'phone',
  'multi_phone',
  'integer',
  'decimal',
  'currency',
  'boolean',
  'date',
  'datetime',
  'duration',
  'enum',
  'multi_enum',
  'image',
  'attachments',
  'relation',
  'relation_many',
  'parent',
  'lookup',
  'rollup',
];
const typeChoices = computed(() =>
  [...model.types]
    .sort(
      (a, b) =>
        (typeOrder.indexOf(a.key) < 0 ? typeOrder.length : typeOrder.indexOf(a.key)) -
        (typeOrder.indexOf(b.key) < 0 ? typeOrder.length : typeOrder.indexOf(b.key)),
    )
    .map((type) => ({
      value: type.key,
      label: model.t(`fieldType_${type.key}`),
    })),
);
</script>

<template>
  <section class="grid gap-y-4 settings-field-grid">
    <FieldIdentityInputs
      v-model:label="model.label.value"
      v-model:field-key="model.key.value"
      :type="model.field.value.type"
      :locked="Boolean(model.fieldKey.value)"
      :types="typeChoices"
      :errors="model.inputErrors.value"
      @update:type="model.changedType"
    />
    <UCheckbox
      class="sm:ps-2.5"
      v-if="!generated"
      v-model="model.field.value.required"
      :disabled="
        model.computedField.value ||
        !model.canEdit('required') ||
        (model.field.value.type === 'boolean' && !booleanNullable(model.field.value))
      "
      :label="model.t('required')"
    />
    <UFormField v-if="!generated" class="grid gap-1.5 text-sm" :label="model.t('editability')">
      <USelect
        :model-value="
          model.computedField.value ? 'read_only' : (model.field.value.editability ?? 'editable')
        "
        :disabled="model.computedField.value || !model.canEdit('editability')"
        :items="
          [
            { value: 'editable', label: model.t('editable') },
            { value: 'read_only', label: model.t('readOnly') },
            {
              value: 'read_only_after_create',
              label: model.t('readOnlyAfterCreate'),
            },
            { value: 'api_only', label: model.t('apiOnly') },
          ].filter(
            (item) =>
              item.value !== 'api_only' ||
              !['relation', 'relation_many', 'parent'].includes(model.field.value.type),
          )
        "
        @update:model-value="model.setEditability"
      />
    </UFormField>
    <UCheckbox
      v-if="model.uniqueAvailable.value"
      v-model="model.unique.value"
      :disabled="!model.canEdit('unique')"
      :label="model.t('unique')"
    />
    <UCheckbox
      v-if="model.formulaAllowed.value"
      :model-value="model.field.value.formula?.enabled ?? false"
      :label="model.t('formula')"
      :disabled="!model.canEdit('formula')"
      @update:model-value="model.setFormula($event === true)"
    />
    <UCheckbox
      v-if="!model.computedField.value && !generated"
      :model-value="model.presentation.value['inlineEditable'] !== false"
      :disabled="
        model.computedField.value ||
        !model.canEdit('presentation.inlineEditable') ||
        !(
          (model.field.value.editability ?? 'editable') === 'editable' ||
          (model.field.value.editability === 'read_only' && model.field.value.rules?.editable)
        )
      "
      :label="model.t('inlineEditable')"
      @update:model-value="model.setPresentation('inlineEditable', $event === true)"
    />
    <UCheckbox
      v-if="!['relation', 'relation_many', 'parent'].includes(model.field.value.type)"
      :model-value="model.presentation.value['copyable'] !== false"
      :label="model.t('copyable')"
      :disabled="!model.canEdit('presentation.copyable')"
      @update:model-value="model.setPresentation('copyable', $event === true)"
    />
  </section>
</template>
