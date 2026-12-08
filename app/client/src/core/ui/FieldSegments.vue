<script setup lang="ts">
import { computed, inject, provide, ref } from 'vue';
import UTheme from '@nuxt/ui/components/Theme.vue';
import UFieldGroup from '@nuxt/ui/components/FieldGroup.vue';
import { formFieldInjectionKey } from '@nuxt/ui/composables/useFormField';
import { settingsFieldAnchor, type FieldSize } from '@core/fields/field-theme';
import { focusFieldControl } from './focus-field-control';
import { fieldSegmentContext } from './field-segment-context';

const props = defineProps<{ invalid?: boolean; size?: FieldSize; ungrouped?: boolean }>();
const field = inject(formFieldInjectionKey, undefined);
const parentInvalid = inject(fieldSegmentContext, undefined);
provide(
  fieldSegmentContext,
  computed(() => Boolean(props.ungrouped ? parentInvalid?.value : props.invalid)),
);
const group = ref<InstanceType<typeof UFieldGroup>>();
const element = computed<HTMLElement | undefined>(() => group.value?.$el);
const menuDefaults = computed(() => {
  const reference = settingsFieldAnchor(element.value);
  if (!reference) return {};
  const menu = { content: { reference, align: 'start' as const } };
  return { select: menu, selectMenu: menu, inputMenu: menu };
});
defineExpose({ element });
</script>

<template>
  <slot v-if="ungrouped" />
  <UFieldGroup
    v-else
    ref="group"
    :size="size"
    class="field-segments field-segments-native w-full min-w-0 items-stretch"
    :data-field-segments-invalid="invalid ? '' : undefined"
    role="group"
    :aria-labelledby="$attrs['aria-label'] ? undefined : field?.labelId"
    @click="focusFieldControl"
  >
    <UTheme :props="menuDefaults">
      <slot />
      <slot name="actions" />
      <slot name="fx" />
    </UTheme>
  </UFieldGroup>
</template>

<style scoped>
.field-segments > :deep(:first-child) {
  flex: 1 1 0;
  min-width: 0;
}
</style>
