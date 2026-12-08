<script setup lang="ts">
import UCollapsible from '@nuxt/ui/components/Collapsible.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed, ref, watch } from 'vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import UInputMenu from '@nuxt/ui/components/InputMenu.vue';
import { fieldFocusClasses } from '@core/fields/field-theme';
import { datePattern } from '@core/fields/temporal-format';
import USelect from '@nuxt/ui/components/Select.vue';
import { booleanMode } from '@core/fields/handlers/boolean-handler';
import UButton from '@nuxt/ui/components/Button.vue';
import currencies from '@resources/forms/FieldEditor/currencies.json';
import source from '@resources/forms/FieldEditor/configs.json';
import JsonEditor from '@core/ui/JsonEditor.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useLabels } from '@core/i18n/use-labels';
import EnumOptionsEditor from '@core/fields/EnumOptionsEditor.vue';
import PhoneFormatSettings from '@core/fields/views/PhoneFormatSettings.vue';
import { isGeneratedField } from '@core/fields/generated-field';
import { usePhoneDefaults } from '@core/fields/phone-defaults';
const uiText = useUiText();
const props = defineProps<{
  type: string;
  config: Record<string, unknown>;
  publishedOptionKeys?: readonly string[];
}>();
const emit = defineEmits<{
  change: [config: Record<string, unknown>];
  validity: [valid: boolean];
}>();
const { t, locale } = useLabels();
const phoneDefaults = usePhoneDefaults(() => ['phone', 'multi_phone'].includes(props.type));
const currencyChoices = computed(() => {
  const names = new Intl.DisplayNames(locale.value, { type: 'currency' });
  return currencies.map(({ code, name, symbol }) => ({
    value: code,
    label:
      (locale.value.startsWith('ru') ? name : (names.of(code) ?? name)) +
      ' — ' +
      code +
      ' ' +
      symbol,
  }));
});
const advanced = ref(JSON.stringify(props.config, null, 2));
const invalidControls = ref<Record<string, { input: string; message: string }>>({});
const descriptors: Record<
  string,
  readonly {
    key: string;
    kind: string;
  }[]
> = source;
const dateFormats = computed(() =>
  ['dd.mm.yyyy', 'yyyy-mm-dd', 'dd mmm yyyy', 'dd mmmm yyyy'].map((pattern) =>
    props.type === 'datetime' ? pattern + ', HH:mm' : pattern,
  ),
);
const controls = computed(() => descriptors[props.type] ?? []);
const uuidVersions = [1, 4, 7].map((version) => ({ value: version, label: String(version) }));
const numberDefaults: Record<string, number> = { digits: 6, start: 1 };
const integerBounds: Record<string, { min: number; max: number; messageKey: string }> = {
  precision: { min: 0, max: 12, messageKey: 'settingsEnterANumberFrom0To12' },
  digits: { min: 1, max: 19, messageKey: 'fieldConfig_digitsError' },
  start: { min: 0, max: Number.MAX_SAFE_INTEGER, messageKey: 'fieldConfig_startError' },
};
const numberAffixes = computed(() => ({
  prefix: String(props.config['prefix'] ?? ''),
  suffix: String(props.config['suffix'] ?? ''),
}));
const affixError = computed(() => {
  if (props.type !== 'auto_number') return undefined;
  const affixes = numberAffixes.value.prefix + numberAffixes.value.suffix;
  if (affixes.includes('\0')) return translateUi('fieldConfig_affixInvalid');
  if (Array.from(affixes).length > 481) return translateUi('fieldConfig_affixTooLong');
  return undefined;
});
const numberPreview = computed(() => {
  const { prefix, suffix } = numberAffixes.value;
  const start = String(props.config['start'] ?? numberDefaults['start']);
  const digits = Number(props.config['digits'] ?? numberDefaults['digits']);
  return prefix + start.padStart(digits, '0') + suffix;
});
const advancedConfig = computed(() => {
  try {
    const value: unknown = JSON.parse(advanced.value);
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
});
watch(
  () =>
    Boolean(advancedConfig.value) &&
    !Object.keys(invalidControls.value).length &&
    !affixError.value,
  (valid) => emit('validity', valid),
  { immediate: true, flush: 'sync' },
);
function update(key: string, value: unknown, kind: string) {
  const raw = String(value);
  const text = kind === 'affix' ? raw : raw.trim();
  const next = { ...props.config };
  if (text === '') delete next[key];
  else if (kind === 'integer') {
    const number = Number(text);
    const bounds = integerBounds[key];
    if (!/^-?\d+$/.test(text) || !Number.isSafeInteger(number)) {
      invalidControls.value[key] = {
        input: raw,
        message: translateUi(
          key === 'start' && bounds ? bounds.messageKey : 'settingsEnterAnInteger',
        ),
      };
      return;
    }
    if (bounds && (number < bounds.min || number > bounds.max)) {
      invalidControls.value[key] = {
        input: raw,
        message: translateUi(bounds.messageKey),
      };
      return;
    }
    next[key] = number;
  } else next[key] = text;
  delete invalidControls.value[key];
  emit('change', next);
}
function applyJson() {
  const parsed = advancedConfig.value;
  if (!parsed) return;
  advanced.value = JSON.stringify(parsed, null, 2);
  invalidControls.value = {};
  emit('change', parsed);
}
watch(
  () => props.config,
  (value, previous) => {
    if (advanced.value === JSON.stringify(previous, null, 2))
      advanced.value = JSON.stringify(value, null, 2);
  },
);
function controlError(key: string) {
  return invalidControls.value[key]?.message ?? (key === 'suffix' ? affixError.value : undefined);
}
</script>
<template>
  <div class="field-settings-grid">
    <PhoneFormatSettings
      class="field-settings-grid gap-x-0"
      v-if="['phone', 'multi_phone'].includes(type)"
      :config="config"
      :defaults="phoneDefaults?.data.value"
      inherit
      @change="emit('change', $event)"
    />
    <div v-if="type === 'boolean'" class="field-settings-grid text-sm">
      <UFormField :label="uiText('settingsDisplay')">
        <USelect
          class="w-full"
          :model-value="booleanMode({ config })"
          :items="[
            { value: 'select', label: uiText('list') },
            { value: 'checkbox', label: uiText('settingsCheckbox') },
            { value: 'switch', label: uiText('settingsSwitch') },
          ]"
          @update:model-value="
            emit('change', {
              ...config,
              displayMode: $event,
              nullable: $event === 'select' ? config['nullable'] !== false : false,
            })
          "
        />
      </UFormField>
      <UCheckbox
        :model-value="booleanMode({ config }) === 'select' && config['nullable'] !== false"
        :disabled="booleanMode({ config }) !== 'select'"
        :label="uiText('settingsAllowEmptyValues')"
        @update:model-value="emit('change', { ...config, nullable: $event === true })"
      />
    </div>
    <UFormField v-if="type === 'uuid'" :label="t('fieldConfig_version')">
      <USelect
        class="w-full"
        :aria-label="t('fieldConfig_version')"
        :model-value="Number(config['version'] ?? 4)"
        :items="uuidVersions"
        @update:model-value="emit('change', { ...config, version: $event })"
      />
    </UFormField>
    <div v-if="controls.length" class="field-settings-grid">
      <UFormField
        v-for="control in controls"
        :key="control.key"
        size="md"
        :label="t(`fieldConfig_${control.key}`)"
        :error="controlError(control.key)"
        :ui="{ error: 'sr-only' }"
      >
        <USelectMenu
          value-key="value"
          class="w-full"
          v-if="control.key === 'currency'"
          :aria-label="t('fieldConfig_currency')"
          :model-value="String(config[control.key] ?? '')"
          :items="currencyChoices"
          @update:model-value="update(control.key, $event, control.kind)"
        />
        <FieldErrorTooltip
          v-else
          v-slot="{ invalid, describedBy }"
          :error="controlError(control.key)"
        >
          <component
            :is="control.kind === 'integer' || control.kind === 'decimal' ? NumericInput : UInput"
            :mode="control.kind === 'decimal' ? 'decimal' : undefined"
            :model-value="invalidControls[control.key]?.input ?? String(config[control.key] ?? '')"
            :min="integerBounds[control.key]?.min"
            :max="integerBounds[control.key]?.max"
            :placeholder="
              type === 'auto_number' && numberDefaults[control.key] !== undefined
                ? String(numberDefaults[control.key])
                : control.key === 'precision' && type === 'currency'
                  ? '2'
                  : undefined
            "
            :color="invalid ? 'error' : undefined"
            :aria-invalid="invalid || undefined"
            :aria-describedby="describedBy"
            @update:model-value="update(control.key, $event, control.kind)"
          />
        </FieldErrorTooltip>
      </UFormField>
    </div>
    <UFormField
      v-if="type === 'auto_number' && !Object.keys(invalidControls).length && !affixError"
      size="md"
      :label="t('fieldConfig_preview')"
    >
      <UInput
        :aria-label="t('fieldConfig_preview')"
        :model-value="numberPreview"
        variant="none"
        disabled
        :ui="{ base: fieldFocusClasses.dormant }"
      />
    </UFormField>
    <div v-if="type === 'date' || type === 'datetime'" class="field-settings-grid text-sm">
      <UFormField :label="uiText('settingsDateFormat')">
        <UInputMenu
          mode="autocomplete"
          open-on-focus
          :items="dateFormats"
          class="w-full"
          :model-value="String(config['displayFormat'] ?? '')"
          :placeholder="datePattern({}, type === 'date')"
          @update:model-value="update('displayFormat', $event ?? '', 'text')"
        />
      </UFormField>
      <p class="text-muted">
        {{ uiText('settingsDdDayMmMonthMmmAbbreviatedMonth') }}
      </p>
      <UCheckbox
        :model-value="config['relativeDisplay'] === true"
        :label="uiText('settingsUseRelativeDatesInReadMode')"
        @update:model-value="emit('change', { ...config, relativeDisplay: $event === true })"
      />
    </div>
    <EnumOptionsEditor
      :published-keys="publishedOptionKeys"
      class="field-settings-wide"
      v-if="
        (type === 'enum' || type === 'multi_enum') &&
        (config['optionSource'] as { kind?: string } | undefined)?.kind !== 'catalog'
      "
      :config="config"
      @change="emit('change', $event)"
    />
    <UCollapsible :unmount-on-hide="false" v-if="!isGeneratedField(type)" class="text-sm">
      <template #default="{ open }">
        <UButton
          type="button"
          size="md"
          color="neutral"
          variant="ghost"
          :icon="open ? 'i-tabler-chevron-up' : 'i-tabler-chevron-down'"
          class="w-full justify-start"
          :label="t('advanced')"
        />
      </template>
      <template #content>
        <div class="mt-3 space-y-2">
          <JsonEditor
            v-model="advanced"
            :rows="7"
            :label="t('fieldConfig')"
            :error="advancedConfig ? undefined : t('jsonInvalid')"
          />
          <UButton
            color="neutral"
            variant="outline"
            size="sm"
            :disabled="!advancedConfig"
            @click="applyJson"
            >{{ t('apply') }}</UButton
          >
        </div>
      </template>
    </UCollapsible>
  </div>
</template>
