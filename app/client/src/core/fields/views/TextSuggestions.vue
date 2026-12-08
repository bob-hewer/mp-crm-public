<script setup lang="ts">
import FieldSegments from '@core/ui/FieldSegments.vue';
import { computed } from 'vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UInputMenu from '@nuxt/ui/components/InputMenu.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import { useAvailableOptions } from '../use-available-options';
import type { ControlProps } from './control-props';
import { useDormantControl } from '../use-dormant-control';
import { fieldFocusClasses } from '../field-theme';

const props = defineProps<ControlProps>();
const emit = defineEmits<{ change: [value: string | boolean] }>();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const choices = useAvailableOptions(props, [], 'suggest');
const { bind } = useDormantControl(() => props.dormant);
const items = computed(() =>
  choices.available.value.map((item) => ({
    label: item.label,
    value: item.label,
    description: item.description,
    ...(item.icon ? { icon: `i-tabler-${item.icon}` } : {}),
  })),
);
</script>
<template>
  <div class="field-text-suggestions grid min-w-0 gap-1">
    <FieldSegments :ungrouped="!$slots.fx" :size="size" :invalid="invalid">
      <UInput
        v-if="dormant || disabled || readOnly"
        :ref="bind"
        :id="id"
        :size="size"
        :variant="disabled || readOnly ? 'none' : 'ghost'"
        :disabled="disabled || readOnly"
        :model-value="String(input)"
        :aria-label="label ?? field.key"
        :placeholder="placeholder"
        :ui="{
          base: `${fieldFocusClasses.input} ${disabled || readOnly ? fieldFocusClasses.dormant : ''}`,
        }"
        class="field-text-input w-full"
        :class="{ 'field-text-input--md': size !== 'sm', 'linear-input-empty': input === '' }"
      >
        <template v-if="$slots.trailing" #trailing><slot name="trailing" /></template>
      </UInput>
      <UInputMenu
        v-else
        :ref="bind"
        :size="size"
        mode="autocomplete"
        value-key="value"
        :items="items"
        :model-value="String(input)"
        :id="id"
        :aria-label="label ?? field.key"
        :aria-invalid="invalid || undefined"
        :aria-describedby="describedBy"
        :placeholder="placeholder"
        :required="field.required"
        :type="
          field.config['inputType'] === 'password'
            ? 'password'
            : field.config['inputType'] === 'email'
              ? 'email'
              : field.type === 'url'
                ? 'url'
                : 'text'
        "
        :disabled="disabled"
        :variant="invalid ? 'outline' : controls.variant('input')"
        :color="invalid ? 'error' : undefined"
        :highlight="invalid || controls.isActive('input')"
        :loading="choices.pending.value"
        :clear="!field.required && controls.isActive('input')"
        :ui="{ base: fieldFocusClasses.input, content: 'z-50' }"
        open-on-focus
        class="field-text-input field-text-suggestions-menu w-full"
        :class="{ 'field-text-input--md': size !== 'sm', 'linear-input-empty': input === '' }"
        :data-quiet="quiet ? 'true' : undefined"
        @update:model-value="emit('change', String($event ?? ''))"
        @focus="controls.focus('input')"
        @blur="controls.blur('input', $event)"
      />
      <template v-if="$slots.fx" #fx><slot name="fx" /></template>
    </FieldSegments>
    <ErrorState v-if="choices.error.value" :error="choices.error.value" />
  </div>
</template>
