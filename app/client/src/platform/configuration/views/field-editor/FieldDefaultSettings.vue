<script setup lang="ts">
import { computed } from 'vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useFieldEditorContext } from '../../application/field-editor-context';
import { sourceFieldDescriptor } from '../../application/source-field-descriptor';
import { booleanNullable } from '@core/fields/handlers/boolean-handler';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
const model = useFieldEditorContext();
const fields = requireInjection(fieldsPort);
const descriptor = computed(() =>
  sourceFieldDescriptor(model.key.value, model.field.value, model.catalogs.value),
);
const editor = computed(() => fields.resolve(descriptor.value).edit);
const itemError = computed(() =>
  Boolean(
    model.defaultControls.value?.invalid &&
    (model.defaultControls.value.rows || model.defaultControls.value.addition !== undefined),
  ),
);
</script>
<template>
  <section v-if="!model.computedField.value" class="space-y-2">
    <UCheckbox
      v-model="model.hasDefault.value"
      :label="model.t('hasDefault')"
      :disabled="
        !model.canEdit('defaultValue') ||
        (model.field.value.type === 'boolean' && !booleanNullable(model.field.value))
      "
    />
    <FieldErrorTooltip
      v-slot="{ invalid, describedBy }"
      :error="itemError ? undefined : model.defaultError.value"
    >
      <component
        v-if="model.hasDefault.value"
        :is="editor"
        :field="descriptor"
        :input="model.defaultInput.value"
        :control-draft="model.defaultControls.value"
        :disabled="!model.canEdit('defaultValue')"
        :invalid="invalid"
        :described-by="describedBy"
        options-purpose="default"
        @change="
          model.defaultControls.value = undefined;
          model.defaultInput.value = $event;
        "
        @pending="
          model.defaultControls.value = $event;
          model.defaultError.value = '';
        "
      />
    </FieldErrorTooltip>
  </section>
</template>
