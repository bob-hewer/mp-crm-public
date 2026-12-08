<script setup lang="ts">
import { useFieldEditorContext } from '../../application/field-editor-context';
import FieldConfigEditor from '../FieldConfigEditor.vue';
import FieldOptionSourceSettings from './FieldOptionSourceSettings.vue';
import ExpressionFieldSettings from './ExpressionFieldSettings.vue';
const model = useFieldEditorContext();
</script>
<template>
  <fieldset :disabled="!model.canEdit('config')" class="field-settings-grid">
    <FieldOptionSourceSettings
      v-if="
        !model.derived.value &&
        ['enum', 'multi_enum', 'short_text', 'long_text', 'url', 'string_array'].includes(
          model.field.value.type,
        )
      "
      :config="model.field.value.config ?? {}"
      :published-option-keys="model.publishedOptionKeys.value"
      :catalogs="model.catalogs.value"
      :type="model.field.value.type"
      @change="model.field.value.config = $event"
    />
    <ExpressionFieldSettings
      v-if="model.field.value.type === 'expression'"
      :config="model.field.value.config ?? {}"
      :sources="model.formulaFields.value"
      :locked-result="model.expressionResultLocked.value"
      @result-type="model.expressionType.value = $event"
      :disabled="!model.canEdit('config')"
      @change="model.field.value.config = $event"
      @validity="model.typeSettingsValid.value = $event"
    />
    <FieldConfigEditor
      v-else-if="!model.derived.value"
      :key="model.field.value.type"
      :published-option-keys="model.publishedOptionKeys.value"
      :type="model.field.value.type"
      :config="model.field.value.config ?? {}"
      @change="model.field.value.config = $event"
      @validity="model.typeSettingsValid.value = $event"
    />
  </fieldset>
</template>
