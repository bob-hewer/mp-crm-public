<script setup lang="ts">
import { computed } from 'vue';
import UInputMenu from '@nuxt/ui/components/InputMenu.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import { useAvailableOptions } from '../use-available-options';
import type { ControlProps } from './control-props';

const props = defineProps<ControlProps>();
const emit = defineEmits<{ change: [value: string | boolean] }>();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const choices = useAvailableOptions(props, [], 'suggest');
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
  <div class="field-control-stack grid min-w-0 gap-1">
    <div class="field-suggestion-control" :data-quiet="quiet ? 'true' : undefined">
      <UInputMenu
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
        :variant="controls.variant('input')"
        :loading="choices.pending.value"
        :clear="controls.isActive('input')"
        open-on-focus
        class="field-input-control field-input-control--embedded"
        :data-quiet="quiet ? 'true' : undefined"
        @update:model-value="emit('change', String($event ?? ''))"
        @focus="controls.focus('input')"
        @blur="controls.blur('input', $event)"
        @clear="emit('change', '')"
      >
      </UInputMenu>
      <div
        class="field-suggestion-control__actions"
        :class="{ invisible: controls.isActive('input') }"
      >
        <slot name="trailing" />
      </div>
    </div>
    <ErrorState v-if="choices.error.value" :error="choices.error.value" />
  </div>
</template>
