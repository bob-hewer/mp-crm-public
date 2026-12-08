<script setup lang="ts">
import { computed, inject, provide, type Component } from 'vue';
import { formFieldInjectionKey } from '@nuxt/ui/composables/useFormField';
import { requireInjection } from '@core/runtime/injection';
import { fieldsPort } from '@core/runtime/ports';
import FieldSegments from '@core/ui/FieldSegments.vue';
import type { ControlProps } from './views/control-props';

defineOptions({ inheritAttrs: false });
const props = defineProps<ControlProps & { editor?: Component }>();
const formField = inject(formFieldInjectionKey, undefined);
if (formField) {
  // Nuxt inputs take their error state from UFormField before falling back to their props.
  provide(
    formFieldInjectionKey,
    computed(() => ({
      ...formField.value,
      error:
        formField.value.error ||
        props.invalid ||
        Boolean(
          props.controlDraft?.invalid &&
          !props.controlDraft.rows &&
          props.controlDraft.addition === undefined,
        ),
    })),
  );
}
const fields = requireInjection(fieldsPort);
const implementation = computed(() => props.editor ?? fields.resolve(props.field).edit);
// Compound editors place Fx beside their actual input. Validation, option lists
// and collection rows can then live outside the native group.
const ownsSegments = computed(
  () =>
    'ownsFieldSegments' in implementation.value && implementation.value.ownsFieldSegments === true,
);
const input = computed(() => {
  const { editor: _editor, ...input } = props;
  return input;
});
</script>

<template>
  <FieldSegments v-if="$slots.fx && !ownsSegments" :size="size" :invalid="invalid">
    <component :is="implementation" v-bind="{ ...input, ...$attrs }">
      <template
        v-for="name in Object.keys($slots).filter((key) => key !== 'fx')"
        #[name]="slotProps"
      >
        <slot :name="name" v-bind="slotProps ?? {}" />
      </template>
    </component>
    <template #fx><slot name="fx" /></template>
  </FieldSegments>
  <component v-else :is="implementation" v-bind="{ ...input, ...$attrs }">
    <template v-for="(_, name) in $slots" #[name]="slotProps">
      <slot :name="name" v-bind="slotProps ?? {}" />
    </template>
  </component>
</template>
