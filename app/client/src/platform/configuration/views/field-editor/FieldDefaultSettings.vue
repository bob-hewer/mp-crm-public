<script setup lang="ts">
import { computed } from 'vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import FieldEditor from '@core/fields/FieldEditor.vue';
import type { DraftEntry } from '@core/forms/record-draft';
import { booleanNullable } from '@core/fields/handlers/boolean-handler';
import { useFieldEditorContext } from '../../application/field-editor-context';
import { sourceFieldDescriptor } from '../../application/source-field-descriptor';

const model = useFieldEditorContext();
const descriptor = computed(() =>
  sourceFieldDescriptor(model.key.value, model.field.value, model.catalogs.value),
);
function change(entry: DraftEntry) {
  model.defaultInput.value = entry.input;
  model.defaultControls.value = entry.controls;
  if (entry.controls) model.defaultError.value = '';
}
</script>

<template>
  <section v-if="!model.computedField.value" class="field-settings-grid">
    <UCheckbox
      v-model="model.hasDefault.value"
      :label="model.t('hasDefault')"
      :disabled="
        !model.canEdit('defaultValue') ||
        (model.field.value.type === 'boolean' && !booleanNullable(model.field.value))
      "
    />
    <FieldEditor
      v-if="model.hasDefault.value"
      :field="descriptor"
      :label="model.t('hasDefault')"
      :entry="{
        state: 'value',
        input: model.defaultInput.value,
        controls: model.defaultControls.value,
      }"
      :disabled="!model.canEdit('defaultValue')"
      :error="model.defaultError.value"
      options-purpose="default"
      hide-label
      @change="change"
    />
  </section>
</template>
