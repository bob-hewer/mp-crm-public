<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref } from 'vue';
import UCheckbox from '@nuxt/ui/components/Checkbox.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import { useLabels } from '@core/i18n/use-labels';
import { useObject } from '@core/records/use-record-queries';
import type { Filter } from '@core/records/contracts';
import type { ConfigurationBundle, EntitySource, FieldSource } from '../../application/contracts';
import { relationEndpointRows } from '../../application/relation-authoring';
const uiText = useUiText();
const props = defineProps<{
  field: FieldSource;
  fieldKey: string;
  entity: EntitySource;
  bundle: ConfigurationBundle;
}>();
const emit = defineEmits<{ change: [config: Record<string, unknown>] }>();
const labels = useLabels();
const targets = computed(
  () =>
    relationEndpointRows(props.bundle, props.entity.key).find((row) => row.field === props.fieldKey)
      ?.relatedObjects ?? [],
);
const chosen = ref('');
const target = computed(() => chosen.value || targets.value[0] || '');
const definition = useObject(target);
const filters = computed<Filter[]>(() => {
  const source = props.field.config?.['filters'];
  if (!source || typeof source !== 'object' || Array.isArray(source)) return [];
  const value = (source as Record<string, unknown>)[target.value];
  return Array.isArray(value) ? (value as Filter[]) : [];
});
function update(value: Filter[]) {
  emit('change', {
    ...props.field.config,
    filters: {
      ...(props.field.config?.['filters'] as Record<string, unknown> | undefined),
      [target.value]: value,
    },
  });
}
</script>
<template>
  <section class="field-settings-grid">
    <UCheckbox
      :model-value="field.config?.['allowCreate'] !== false"
      :label="uiText('allowRelatedRecordCreation')"
      @update:model-value="emit('change', { ...field.config, allowCreate: $event === true })"
    />
    <span class="field-settings-heading text-sm font-medium">{{
      uiText('settingsRelatedRecordSelectionFilter')
    }}</span>
    <USelect v-if="targets.length > 1" v-model="chosen" :items="targets" />
    <FilterBuilder
      v-if="definition.data.value"
      :metadata="definition.data.value"
      :model-value="filters"
      :source-fields="
        Object.entries(entity.fields)
          .filter(([, value]) => !value.archived)
          .map(([key, value]) => ({
            value: key,
            label: labels.field(entity.key, key),
            type: value.type,
          }))
      "
      @update:model-value="update"
    />
    <p v-else class="text-sm text-muted">
      {{ uiText('settingsPublishTheRelatedObjectToConfigureIts') }}
    </p>
  </section>
</template>
