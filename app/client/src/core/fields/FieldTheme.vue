<script setup lang="ts">
import { computed } from 'vue';
import UTheme from '@nuxt/ui/components/Theme.vue';
import { fieldFocusClasses, type FieldSize } from './field-theme';

const props = withDefaults(defineProps<{ size?: FieldSize; settings?: boolean }>(), { size: 'md' });
const defaults = computed(() => {
  const size = props.size;
  // Nested authoring forms inherit settings widths through UTheme, while an
  // embedded record card supplies its own sm presentation.
  const layout = (name: string) =>
    props.settings ? { class: name } : size === 'sm' ? { class: '' } : {};
  const field = layout('settings-field');
  const input = { ...field, size, ui: { base: fieldFocusClasses.input } };
  const composite = { ...field, size, ui: { base: fieldFocusClasses.composite } };
  const button = { size, ui: { base: fieldFocusClasses.button } };
  return {
    input,
    textarea: input,
    select: input,
    selectMenu: input,
    inputMenu: {
      ...field,
      size,
      ui: { base: `${fieldFocusClasses.input} ${fieldFocusClasses.composite}` },
    },
    inputTags: composite,
    inputDate: composite,
    inputTime: composite,
    fileUpload: field,
    editor: field,
    radioGroup: field,
    button,
    checkbox: { size, ui: { base: fieldFocusClasses.button } },
    switch: button,
    fieldGroup: { size, ...layout('settings-field-group') },
    formField: { size },
    badge: { size },
  };
});
</script>

<template>
  <UTheme :props="defaults"><slot /></UTheme>
</template>
