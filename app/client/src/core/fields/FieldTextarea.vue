<script setup lang="ts">
import { computed, useTemplateRef } from 'vue';
import UTextarea, { type TextareaProps } from '@nuxt/ui/components/Textarea.vue';
import { useFieldGroup } from '@nuxt/ui/composables/useFieldGroup';
import textareaTheme from '#build/ui/textarea';
import { fieldFocusClasses } from './field-theme';

const props = defineProps<{ size?: TextareaProps['size']; ui?: TextareaProps['ui'] }>();
const textarea = useTemplateRef('textarea');
defineExpose({ autoResize: () => textarea.value?.autoResize() });
const { orientation, size } = useFieldGroup<TextareaProps>(props);
const ui = computed(() => {
  const grouped = orientation.value && textareaTheme.variants.fieldGroup[orientation.value];
  return {
    ...props.ui,
    root: [props.ui?.root, grouped && grouped.root].filter(Boolean).join(' '),
    base: [props.ui?.base, grouped && grouped.base, fieldFocusClasses.input]
      .filter(Boolean)
      .join(' '),
  };
});
</script>

<template>
  <UTextarea ref="textarea" :size="size" :ui="ui">
    <template v-for="(_, name) in $slots" #[name]="slotProps">
      <slot :name="name" v-bind="slotProps ?? {}" />
    </template>
  </UTextarea>
</template>
