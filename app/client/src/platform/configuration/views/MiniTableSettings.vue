<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInputMenu from '@nuxt/ui/components/InputMenu.vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import DisplayFieldsPicker from '@core/records/views/DisplayFieldsPicker.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import ErrorState from '@core/ui/ErrorState.vue';
import { useObject } from '@core/records/use-record-queries';
import { useLabels } from '@core/i18n/use-labels';
import type { LayoutWidget, MiniTableColumns } from '@core/layouts/widget-contracts';
import type { CardVariant } from '@core/layouts/card-layout';
import { miniTableColumns } from '@core/layouts/mini-table';
import type { ConfigurationBundle } from '../application/contracts';
import { setMiniTableColumns } from '../application/related-layout';

const props = defineProps<{
  widget: LayoutWidget;
  targets: readonly string[];
  fieldsOnly?: boolean;
  variant: CardVariant;
  bundle: ConfigurationBundle;
}>();
const emit = defineEmits<{ change: [bundle: ConfigurationBundle, widget: LayoutWidget] }>();
const labels = useLabels();
const target = ref('');
watch(
  () => props.targets,
  (targets) => {
    if (!targets.includes(target.value)) target.value = targets[0] ?? '';
  },
  { immediate: true },
);
const metadata = useObject(target);
const layout = computed(
  () =>
    props.bundle.layouts.find(
      (layout) => layout.entity === target.value && layout.kind === 'detail',
    ) ?? metadata.data.value?.detailLayout,
);
const display = computed(() => {
  const value = props.widget.miniTable?.display ?? 'table';
  return value === 'list' && props.widget.collectionStyle === 'chips' ? 'tags' : value;
});
function changeDisplay(value: unknown) {
  if (value !== 'list' && value !== 'table' && value !== 'tags') return;
  const widget: LayoutWidget = {
    ...props.widget,
    miniTable: { ...props.widget.miniTable, display: value },
  };
  if (value === 'list') delete widget.collectionStyle;
  emit('change', props.bundle, widget);
}
const preset = computed(() => props.widget.miniTable?.presets?.[target.value]);
const missingPreset = computed(() =>
  Boolean(preset.value && !layout.value?.miniTablePresets?.[preset.value]),
);
const spec = computed<MiniTableColumns>(() =>
  metadata.data.value
    ? miniTableColumns(metadata.data.value, props.widget, props.variant, layout.value)
    : { columns: [] },
);
const presets = computed(() => [
  { value: '__object', label: labels.t('relationMiniTableDefault') },
  ...Object.entries(layout.value?.miniTablePresets ?? {}).map(([value, item]) => ({
    value,
    label: item.name,
  })),
]);
function choose(value: unknown) {
  if (
    typeof value !== 'string' ||
    (value !== '__object' && !layout.value?.miniTablePresets?.[value])
  )
    return;
  const references = { ...props.widget.miniTable?.presets };
  if (value === '__object') delete references[target.value];
  else references[target.value] = value;
  emit('change', props.bundle, {
    ...props.widget,
    miniTable: { ...props.widget.miniTable, presets: references },
  });
}
function update(value: MiniTableColumns, create?: { id: string; name: string }) {
  if (!metadata.data.value) return;
  const next = setMiniTableColumns(
    props.bundle,
    metadata.data.value,
    props.widget,
    props.variant,
    value,
    create,
  );
  if (next) emit('change', next.bundle, next.widget);
}
function createPreset(value: string) {
  const name = value.trim();
  if (!name || name.length > 120 || missingPreset.value) return;
  const existing = presets.value.find((item) => item.label === name);
  if (existing) return choose(existing.value);
  update(spec.value, { id: 'mini-' + crypto.randomUUID(), name });
}
</script>
<template>
  <div class="grid min-w-0 gap-3">
    <label v-if="!fieldsOnly" class="grid gap-1 text-sm">
      {{ labels.t('relationDisplay') }}
      <USelect
        :model-value="display"
        :items="[
          { value: 'list', label: labels.t('relationDisplayList') },
          { value: 'table', label: labels.t('relationDisplayTable') },
          { value: 'tags', label: labels.t('relationDisplayTags') },
        ]"
        :aria-label="labels.t('relationDisplay')"
        @update:model-value="changeDisplay"
      />
    </label>
    <USelect
      v-if="targets.length > 1"
      v-model="target"
      :items="targets.map((value) => ({ value, label: labels.entity(value) }))"
      :aria-label="labels.t('relationMiniTableTarget')"
    />
    <ErrorState
      v-if="metadata.error.value"
      :error="metadata.error.value"
      @retry="metadata.refetch()"
    />
    <FilterBuilder
      v-if="!fieldsOnly && metadata.data.value"
      embedded
      :metadata="metadata.data.value"
      :model-value="widget.view?.filters ?? []"
      :label="labels.t('relationAdditionalFilters')"
      @update:model-value="
        emit('change', bundle, {
          ...widget,
          view: { ...widget.view, views: widget.view?.views ?? ['table'], filters: $event },
        })
      "
    />
    <UCheckbox
      v-if="!fieldsOnly && display === 'tags'"
      :model-value="widget.collectionStyle === 'chips'"
      :label="labels.t('relationRectangularTags')"
      @update:model-value="
        emit('change', bundle, {
          ...widget,
          miniTable: { ...widget.miniTable, display: 'tags' },
          collectionStyle: $event === true ? 'chips' : undefined,
        })
      "
    />
    <section v-if="fieldsOnly" class="grid min-w-0 gap-3">
      <h3 class="text-sm font-semibold">{{ labels.t('relationMiniTable') }}</h3>
      <p class="flex flex-wrap items-center gap-x-2 text-sm">
        <span class="text-muted">{{ labels.t('relationMiniTableVariant') }}</span>
        <strong>{{
          labels.t(variant === 'full' ? 'relationMiniTableFull' : 'relationMiniTableStandard')
        }}</strong>
      </p>
      <label class="grid gap-1 text-sm">
        {{ labels.t('relationMiniTablePreset') }}
        <UInputMenu
          value-key="value"
          :items="presets"
          :model-value="preset ?? '__object'"
          :create-item="
            !missingPreset && presets.length <= 100 ? { when: 'always', position: 'bottom' } : false
          "
          :disabled="!metadata.data.value"
          :maxlength="120"
          :placeholder="labels.t('relationMiniTablePresetPlaceholder')"
          :aria-label="labels.t('relationMiniTablePreset')"
          class="w-full min-w-0"
          @update:model-value="choose"
          @create="createPreset"
        >
          <template #create-item-label="{ item }"
            >{{ labels.t('relationMiniTableCreatePreset') }} «{{ item }}»</template
          >
        </UInputMenu>
      </label>
      <ErrorState
        v-if="missingPreset"
        :error="labels.t('relationMiniTableMissing')"
        @retry="metadata.refetch()"
      />
      <template v-else-if="metadata.data.value">
        <div class="grid gap-1 text-sm">
          <h4>{{ labels.t('relationMiniTableColumns') }}</h4>
          <DisplayFieldsPicker
            :metadata="metadata.data.value"
            with-related
            table
            :model-value="spec.columns"
            @update:model-value="update({ ...spec, columns: $event })"
          />
        </div>
      </template>
    </section>
  </div>
</template>
