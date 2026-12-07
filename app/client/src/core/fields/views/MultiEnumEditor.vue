<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import { computed, ref, toRef, watch } from 'vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import OptionPill from '@core/ui/OptionPill.vue';
import type { ControlProps } from './control-props';
import { useCustomEnumOption } from '../use-custom-enum-option';
import { useLabels } from '@core/i18n/use-labels';
import { useControlFocus } from '@core/ui/use-control-focus';
import ClearValueButton from '@core/ui/ClearValueButton.vue';
import { useAvailableOptions } from '../use-available-options';
import ErrorState from '@core/ui/ErrorState.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
const uiText = useUiText();

const props = defineProps<ControlProps & { segmented?: boolean }>();
const controls = useControlFocus(
  () => Boolean(props.quiet),
  () => props.variant,
);
const emit = defineEmits<{ change: [value: string | boolean] }>();
const { t } = useLabels();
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
const options = choices.options;
const values = computed<string[]>(() => {
  try {
    const raw: unknown = JSON.parse(String(props.input));
    return Array.isArray(raw)
      ? raw.filter((value): value is string => typeof value === 'string')
      : [];
  } catch {
    return [];
  }
});
const selected = computed(() =>
  values.value.map(
    (key) => choices.all.value.find((option) => option.key === key) ?? { key, label: key },
  ),
);
const available = computed(() =>
  options.value
    .filter((option) => !option.disabled && !values.value.includes(option.key))
    .map((option) => ({
      label: option.label,
      value: option.key,
      color: option.color,
      icon: option.icon,
      description: option.description,
    })),
);

function commit(next: string[]) {
  emit('change', JSON.stringify(next));
}
function remove(key: string) {
  commit(values.value.filter((value) => value !== key));
}
function add(raw: unknown) {
  if (typeof raw !== 'string' || !raw || values.value.includes(raw)) return;
  if (!options.value.some((option) => option.key === raw && !option.disabled)) return;
  commit([...values.value, raw]);
}
async function addCustom() {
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
  commit([...new Set([...values.value, option.key])]);
}
</script>

<template>
  <div class="enum-control">
    <ErrorState v-if="choices.error.value" :error="choices.error.value" />
    <OptionPillMenu
      v-if="(pills || quiet) && !substitutionLabel"
      :id="id"
      :aria-invalid="invalid || undefined"
      :aria-describedby="describedBy"
      :options="options"
      :values="values"
      multiple
      :label="label ?? field.key"
      :placeholder="t('choose')"
      :disabled="disabled || choices.pending.value || !!choices.error.value"
      :required="field.required"
      @change="commit"
    />
    <template v-else>
      <div v-if="selected.length && !substitutionLabel" class="pill-list">
        <OptionPill
          v-for="option in selected"
          :key="option.key"
          :label="option.label"
          :color="option.color"
          :icon="option.icon"
          :description="option.description"
          :remove-label="uiText('fieldsRemoveValue1', option.label)"
          :remove-disabled="disabled"
          @remove="remove(option.key)"
        />
      </div>
      <FieldSegments
        class="w-full"
        :input="segmented"
        :class="{ 'field-segments--plain': !segmented }"
        :invalid="segmented && invalid"
      >
        <UInput
          v-if="substitutionLabel"
          :model-value="substitutionLabel"
          :variant="segmented ? 'none' : undefined"
          disabled
          class="w-full"
        />
        <USelect
          size="md"
          :variant="controls.variant('selection')"
          @focusin="controls.focus('selection')"
          @focusout="controls.blur('selection')"
          v-else
          :id="id"
          :aria-invalid="invalid || undefined"
          :aria-describedby="describedBy"
          :model-value="undefined"
          :items="available"
          :disabled="
            disabled || choices.pending.value || !!choices.error.value || !available.length
          "
          :placeholder="uiText('fieldsSelect')"
          class="pill-select w-full"
          @update:model-value="add"
          ><template #item="{ item }"
            ><OptionPill
              :label="item.label"
              :color="item.color"
              :icon="item.icon"
              :description="item.description" /></template
        ></USelect>
        <template v-if="$slots.fx" #fx><slot name="fx" /></template>
      </FieldSegments>
    </template>
    <p
      v-if="choices.historical.value.length && !choices.pending.value && !choices.error.value"
      class="w-full text-xs text-muted"
      role="status"
    >
      {{ uiText('fieldsPreviouslySavedUnavailableOptionsAreRetainedBut') }}
    </p>
    <FieldErrorTooltip v-if="custom.enabled.value" :error="customError" v-slot="customValidation">
      <form class="flex w-full gap-1" @submit.prevent="addCustom">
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
