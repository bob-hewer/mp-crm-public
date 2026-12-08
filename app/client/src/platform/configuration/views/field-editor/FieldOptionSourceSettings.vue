<script setup lang="ts">
import UFormField from '@nuxt/ui/components/FormField.vue';
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import { routeNames } from '@core/routing/routes';
import type { CatalogSource } from '../../application/catalogs';
import EnumOptionsEditor from '@core/fields/EnumOptionsEditor.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
const uiText = useUiText();

const props = defineProps<{
  config: Record<string, unknown>;
  publishedOptionKeys?: readonly string[];
  catalogs: readonly CatalogSource[];
  type: string;
}>();
const emit = defineEmits<{ change: [config: Record<string, unknown>] }>();
const reference = computed(
  () => props.config['optionSource'] as { kind?: string; catalogId?: string } | undefined,
);
const chosen = computed(() =>
  reference.value?.kind === 'catalog' ? reference.value.catalogId : 'local',
);
const catalog = computed(() => props.catalogs.find((item) => item.id === chosen.value));
const items = computed(() => [
  { value: 'local', label: translateUi('settingsFieldOptions') },
  ...props.catalogs.map((item) => ({
    value: item.id,
    label: [
      item.label,
      ...(!item.active ? [uiText('automationsInactive')] : []),
      ...(item.owner ? [uiText('settingsManagedCatalog')] : []),
    ].join(' · '),
    disabled: !item.active && item.id !== chosen.value,
  })),
]);
function change(value: unknown) {
  const next = { ...props.config };
  if (value === 'local') {
    delete next['optionSource'];
    if (catalog.value) next['options'] = catalog.value.items.map((item) => ({ ...item }));
  } else {
    const source = props.catalogs.find((item) => item.id === value);
    if (!source || !source.active) return;
    next['optionSource'] = { kind: 'catalog', catalogId: source.id };
    delete next['options'];
    delete next['allowCustomOptions'];
  }
  emit('change', next);
}
const missingSource = computed(() =>
  reference.value?.kind === 'catalog' && !catalog.value
    ? uiText('settingsCatalogUnavailableSelectAnExistingSource')
    : undefined,
);
</script>
<template>
  <section class="field-settings-grid" :aria-label="uiText('settingsOptionSource')">
    <UFormField
      :label="
        ['short_text', 'long_text', 'url', 'string_array'].includes(type)
          ? uiText('settingsSuggestionSource')
          : uiText('settingsOptionSource')
      "
      :error="missingSource"
      :ui="{ error: 'sr-only' }"
    >
      <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="missingSource">
        <USelect
          class="w-full"
          :model-value="chosen"
          :items="items"
          :aria-label="uiText('settingsOptionSource')"
          :aria-invalid="invalid || undefined"
          :aria-describedby="describedBy"
          @update:model-value="change"
        />
      </FieldErrorTooltip>
    </UFormField>
    <p
      v-if="['short_text', 'long_text', 'url', 'string_array'].includes(type)"
      class="text-xs text-muted"
    >
      {{ uiText('settingsSuggestionsDoNotRestrictFreeTextChoosing') }}
    </p>
    <template v-if="catalog">
      <div class="field-settings-wide flex flex-wrap items-center justify-between gap-2">
        <p class="text-sm text-muted">
          {{
            catalog.owner
              ? uiText('settingsAPipelineManagesTheCatalogStructure')
              : uiText('settingsCatalogChangesApplyToAllFieldsThat')
          }}
        </p>
        <UButton
          color="neutral"
          variant="outline"
          size="sm"
          :to="{ name: routeNames.catalogs, query: { catalog: catalog.id } }"
          >{{ uiText('settingsOpenCatalog') }}</UButton
        >
      </div>
      <EnumOptionsEditor
        class="field-settings-wide"
        :config="{ options: catalog.items }"
        mode="catalog"
        read-only
        :show-custom-options="false"
      />
    </template>
    <template v-else-if="reference?.kind === 'catalog'" />
    <EnumOptionsEditor
      :published-keys="publishedOptionKeys"
      class="field-settings-wide"
      v-else-if="['short_text', 'long_text', 'url', 'string_array'].includes(type)"
      :config="config"
      :show-custom-options="false"
      @change="emit('change', $event)"
    />
  </section>
</template>
