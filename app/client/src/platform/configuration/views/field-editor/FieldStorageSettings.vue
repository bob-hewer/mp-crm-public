<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import { useFieldEditorContext } from '../../application/field-editor-context';
const model = useFieldEditorContext();
</script>
<template>
  <UFormField
    v-if="model.computedField.value"
    class="grid gap-1.5 text-sm"
    :label="model.t('storage')"
  >
    <USelect
      v-model="model.field.value.storage"
      :disabled="
        !model.canEdit('storage') ||
        (model.field.value.type === 'lookup' &&
          String(model.calculation.value['mode'] ?? 'sync') !== 'sync')
      "
      :items="[
        { value: 'column', label: model.t('columnStorage') },
        { value: 'virtual', label: model.t('virtual') },
      ]"
    />
  </UFormField>
</template>
