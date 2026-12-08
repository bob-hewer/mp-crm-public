<script setup lang="ts">
import { useFieldEditorContext } from '../../application/field-editor-context';
import FormulaEditor from '../FormulaEditor.vue';
const model = useFieldEditorContext();
</script>
<template>
  <fieldset :disabled="!model.canEdit('formula')">
    <FormulaEditor
      v-if="model.field.value.formula?.enabled"
      :model-value="model.field.value.formula.expression"
      :fields="model.formulaFields.value"
      :disabled="!model.canEdit('formula.expression')"
      :error="model.inputErrors.value.formula"
      @update:model-value="model.setExpression"
    />
  </fieldset>
</template>
