<script setup lang="ts">
import USelect from '@nuxt/ui/components/Select.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USwitch from '@nuxt/ui/components/Switch.vue';
import { computed } from 'vue';
import AppIcon from '@core/ui/AppIcon.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import { booleanMode, booleanNullable } from '../handlers/boolean-handler';
import type { ControlProps } from './control-props';

import { useLabels } from '@core/i18n/use-labels';

const props = defineProps<ControlProps>();
const mode = computed(() => booleanMode(props.field));
const nullable = computed(() => booleanNullable(props.field) && !props.field.required);
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);

const emit = defineEmits<{ change: [value: string | boolean] }>();

const { t } = useLabels();
</script>

<template>
  <div
    v-if="mode !== 'select'"
    class="boolean-control flex h-8 items-center px-2.5"
    :class="{ 'boolean-control--readonly': readOnly }"
  >
    <component
      :is="mode === 'checkbox' ? UCheckbox : USwitch"
      size="md"
      :id="id"
      :model-value="input === true"
      :disabled="disabled || readOnly"
      :aria-label="label ?? field.key"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      @update:model-value="emit('change', $event === true)"
    />
  </div>
  <USelect
    v-else
    size="md"
    :variant="controls.variant('selection')"
    :id="id"
    :model-value="input === true ? 'yes' : input === false ? 'no' : undefined"
    :items="[
      { value: 'yes', label: t('yes') },
      { value: 'no', label: t('no') },
    ]"
    :disabled="disabled"
    :aria-label="label ?? field.key"
    :aria-invalid="invalid || undefined"
    :aria-describedby="describedBy"
    class="w-full"
    @focusin="controls.focus('selection')"
    @focusout="controls.blur('selection', $event)"
    @update:model-value="emit('change', $event === 'yes')"
  >
    <template #default>{{ input === true ? t('yes') : input === false ? t('no') : '' }}</template>
    <template #trailing>
      <ClearValueButton
        v-if="nullable && controls.isActive('selection') && !disabled"
        class="pointer-events-auto"
        data-control-action="selection"
        @pointerdown.stop
        @clear="emit('change', '')"
        @blur="controls.blur('selection', $event)"
      />
      <AppIcon name="chevron-down" :size="16" />
    </template>
  </USelect>
</template>
<style scoped>
.boolean-control--readonly :deep([data-slot='root']),
.boolean-control--readonly :deep([data-slot='base']) {
  opacity: 1;
}
</style>
