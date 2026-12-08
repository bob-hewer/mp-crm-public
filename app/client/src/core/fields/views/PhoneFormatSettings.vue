<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { computed } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import USelectMenu from '@nuxt/ui/components/SelectMenu.vue';
import { useLabels } from '@core/i18n/use-labels';
import { phoneCountries, phoneFormats, phoneSettings, type PhoneDefaults } from '../contact-values';
import '../phone-flags.css';

const props = defineProps<{
  config: Record<string, unknown>;
  defaults?: PhoneDefaults;
  inherit?: boolean;
}>();
const emit = defineEmits<{ change: [value: Record<string, unknown>] }>();
const labels = useLabels();
// Reka reserves an empty value for clearing a selection; it cannot be an option.
const defaultOption = 'default';
const settings = computed(() => phoneSettings(props.config, props.defaults));
const countries = computed(() => [
  {
    value: defaultOption,
    label: props.inherit
      ? `${labels.t('inheritSetting')}${props.defaults?.defaultCountry ? ` (${props.defaults.defaultCountry})` : ''}`
      : labels.t('choose'),
  },
  ...phoneCountries(labels.locale.value),
]);
const formats = computed(() => [
  ...(props.inherit ? [{ value: defaultOption, label: labels.t('inheritSetting') }] : []),
  ...phoneFormats.map((value) => ({ value, label: labels.t(`phoneFormat_${value}`) })),
]);
function update(key: string, value: unknown) {
  const next = { ...props.config };
  if (value === defaultOption && props.inherit) delete next[key];
  else next[key] = value === defaultOption ? null : value;
  emit('change', next);
}
</script>
<template>
  <div class="grid min-w-0 gap-3 settings-field-grid">
    <UFormField class="grid min-w-0 gap-1 text-sm" :label="labels.t('phoneCountryDefault')">
      <USelectMenu
        :model-value="String(config['defaultCountry'] ?? defaultOption)"
        :items="countries"
        value-key="value"
        :search-input="{ placeholder: labels.t('search'), icon: 'i-tabler-search' }"
        :aria-label="labels.t('phoneCountryDefault')"
        :ui="{ base: 'phone-country-label', itemLabel: 'phone-country-label' }"
        class="w-full"
        @update:model-value="update('defaultCountry', $event)"
      />
    </UFormField>
    <UFormField class="grid min-w-0 gap-1 text-sm" :label="labels.t('phoneDisplayFormat')">
      <USelect
        :model-value="
          inherit ? String(config['displayFormat'] ?? defaultOption) : settings.displayFormat
        "
        :items="formats"
        :aria-label="labels.t('phoneDisplayFormat')"
        class="w-full"
        @update:model-value="update('displayFormat', $event)"
      />
    </UFormField>
  </div>
</template>
