<script setup lang="ts">
import { useFieldEditorContext } from '../../application/field-editor-context';
import FieldConfigEditor from '../FieldConfigEditor.vue';
import FieldOptionSourceSettings from './FieldOptionSourceSettings.vue';
const model = useFieldEditorContext();
</script>
<template>
  <fieldset :disabled="!model.canEdit('config')" class="space-y-4">
    <FieldOptionSourceSettings
      v-if="
        !model.derived.value &&
        ['enum', 'multi_enum', 'short_text', 'long_text', 'url', 'string_array'].includes(
          model.field.value.type,
        )
      "
      :config="model.field.value.config ?? {}"
      :catalogs="model.catalogs.value"
      :type="model.field.value.type"
      @change="model.field.value.config = $event"
    />
    <FieldConfigEditor
      v-if="!model.derived.value"
      :key="model.field.value.type"
      :type="model.field.value.type"
      :config="model.field.value.config ?? {}"
      @change="model.field.value.config = $event"
      @validity="model.typeSettingsValid.value = $event"
    />
  </fieldset>
</template>
