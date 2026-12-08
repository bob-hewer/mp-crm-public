<script setup lang="ts">
import USelect from '@nuxt/ui/components/Select.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USwitch from '@nuxt/ui/components/Switch.vue';
import { computed } from 'vue';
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
    class="boolean-control flex items-center px-2.5"
    :class="[size === 'md' ? 'h-8' : 'h-7', { 'boolean-control--readonly': readOnly }]"
  >
    <component
      :is="mode === 'checkbox' ? UCheckbox : USwitch"
      :size="size"
      :id="id"
      :model-value="input === true"
      :disabled="disabled || readOnly"
      :aria-label="label ?? field.key"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      @update:model-value="emit('change', $event === true)"
    />
  </div>
  <component
    v-else
    :is="nullable ? USelectMenu : USelect"
    role="combobox"
    v-bind="
      nullable
        ? {
            searchInput: false,
            valueKey: 'value',
            clear: !disabled && { 'aria-label': t('clear') },
            ui: { clear: 'text-muted' },
          }
        : {}
    "
    :size="size"
    :variant="controls.variant('selection')"
    :color="invalid ? 'error' : undefined"
    :highlight="invalid || controls.isActive('selection')"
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
    @clear="nullable && emit('change', '')"
    @update:model-value="emit('change', $event == null ? '' : $event === 'yes')"
  />
</template>
<style scoped>
.boolean-control--readonly :deep([data-slot='root']),
.boolean-control--readonly :deep([data-slot='base']) {
  opacity: 1;
}
</style>
