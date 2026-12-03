<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { computed, ref, toRef, watch } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import type { ControlProps } from './control-props';
import { useCustomEnumOption } from '../use-custom-enum-option';
import OptionPill from '@core/ui/OptionPill.vue';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useControlFocus } from '@core/ui/use-control-focus';
import { useAvailableOptions } from '../use-available-options';
import ErrorState from '@core/ui/ErrorState.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
const uiText = useUiText();
const props = defineProps<ControlProps>();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const emit = defineEmits<{
  change: [value: string | boolean];
  activate: [];
}>();
const { t, enumLabel } = useLabels();
const draft = ref('');
watch(
  () => props.resetKey,
  () => {
    draft.value = '';
  },
);
const custom = useCustomEnumOption({
  field: toRef(() => props.field),
  objectKey: toRef(() => props.objectKey),
  modelRevision: toRef(() => props.modelRevision),
});
const choices = useAvailableOptions(props, custom.options);
const customError = computed(() => {
  const error = custom.error.value;
  return error ? publicErrorDescription(error) : undefined;
});
const options = computed(() =>
  choices.options.value.map((option) => ({
    ...option,
    label: enumLabel(props.objectKey, props.field.key, option.key, option.label),
    icon: option.icon ?? props.optionIcon,
  })),
);
const items = computed(() => [
  {
    label: '',
    value: -1,
    color: undefined,
    icon: undefined,
    description: undefined,
    disabled: false,
  },
  ...options.value.map((option, index) => ({
    label: option.label,
    value: index,
    color: option.color,
    icon: option.icon,
    description: option.hint ?? option.description,
    disabled: option.disabled,
  })),
]);
const selected = computed(() => choices.all.value.find((option) => option.key === props.input));
function choose(index: unknown) {
  const option = options.value[Number(index)];
  if (option?.disabled) return;
  emit('change', option?.key ?? '');
}

async function add() {
  const option = await custom.add(draft.value);
  if (!option) return;
  draft.value = '';
  if (choices.remote.value) {
    await choices.query.refetch();
    if (!choices.available.value.some((item) => item.key === option.key)) {
      custom.error.value = translateUi('fieldsOptionAddedButUnavailableUnderTheCurrent');
      return;
    }
  }
  emit('change', option.key);
}
</script>
<template>
  <div class="grid gap-2">
    <ErrorState v-if="choices.error.value" :error="choices.error.value" />
    <OptionPillMenu
      v-if="pills || quiet"
      :id="id"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :options="options"
      :values="input ? [String(input)] : []"
      :label="label ?? field.key"
      :placeholder="t('choose')"
      :disabled="disabled || choices.pending.value || !!choices.error.value"
      :required="field.required"
      :deferred="quiet"
      @activate="emit('activate')"
      @change="emit('change', $event[0] ?? '')"
    />
    <USelect
      v-else
      size="md"
      :variant="controls.variant('selection')"
      @focusin="controls.focus('selection')"
      @focusout="controls.blur('selection')"
      :id="id"
      :aria-label="label ?? field.key"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :items="items"
      :placeholder="t('choose')"
      :model-value="options.findIndex((option) => option.key === input)"
      :disabled="disabled || choices.pending.value || !!choices.error.value"
      class="w-full"
      @update:model-value="choose"
    >
      <template #default>
        <OptionPill
          v-if="selected"
          :label="enumLabel(objectKey, field.key, selected.key, selected.label)"
          :color="selected.color"
          :icon="selected.icon"
          :description="selected.description"
        />
        <span v-else>{{ t('choose') }}</span>
      </template>
      <template #item="{ item }"
        ><OptionPill
          :label="item.label"
          :color="item.color"
          :icon="item.icon"
          :description="item.description"
      /></template>
    </USelect>
    <p
      v-if="choices.historical.value.length && !choices.pending.value && !choices.error.value"
      class="text-xs text-muted"
      role="status"
    >
      {{ uiText('fieldsTheSavedValueIsUnavailableForNew') }}
    </p>
    <FieldErrorTooltip v-if="custom.enabled.value" :error="customError" v-slot="customValidation">
      <form class="flex gap-1" @submit.prevent="add">
        <UInput
          size="md"
          :variant="controls.variant('custom')"
          @focus="controls.focus('custom')"
          @blur="controls.blur('custom', $event)"
          v-model="draft"
          :placeholder="t('newOption')"
          :disabled="disabled || custom.pending.value"
          :aria-invalid="customValidation.invalid || undefined"
          :aria-describedby="customValidation.describedBy"
          maxlength="120"
          class="min-w-0 grow"
          ><template #trailing
            ><ClearValueButton
              v-if="controls.isActive('custom')"
              data-control-action="custom"
              :disabled="disabled || custom.pending.value"
              @clear="draft = ''"
              @blur="controls.blur('custom', $event)" /></template
        ></UInput>
        <UButton
          type="submit"
          color="neutral"
          variant="link"
          size="md"
          icon="i-tabler-plus"
          :aria-label="t('add')"
          :loading="custom.pending.value"
          :disabled="disabled || !draft.trim()"
        />
      </form>
    </FieldErrorTooltip>
  </div>
</template>
