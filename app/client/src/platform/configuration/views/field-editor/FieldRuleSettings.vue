<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import type { ConditionMetadata } from '@core/filters/condition-types';
import {
  fieldRuleSource,
  validateFieldRule,
  type FieldRuleKey,
  type FieldRules,
} from '@core/filters/field-rules';
import type { Filter } from '@core/records/contracts';
import { useLabels } from '@core/i18n/use-labels';
import type { EntitySource, FieldSource } from '../../application/contracts';
import { sourceFieldDescriptor } from '../../application/source-field-descriptor';
import { readableSourceFields } from '../../application/source-field-catalogue';
const uiText = useUiText();

const props = defineProps<{
  entity: EntitySource;
  field: FieldSource;
  computedField: boolean;
  envelopeFields?: Readonly<Record<string, FieldSource>>;
}>();
const emit = defineEmits<{ change: [rules: FieldRules] }>();
const labels = useLabels();
const sourceFields = computed(() => readableSourceFields(props.entity, props.envelopeFields));
const metadata = computed<ConditionMetadata>(() => ({
  key: props.entity.key,
  relations: [],
  fields: Object.entries(sourceFields.value)
    .filter(
      ([, source]) =>
        !source.archived &&
        !source.deleted &&
        source.formula?.enabled !== true &&
        fieldRuleSource({ key: '', type: source.type }),
    )
    .map(([key, source]) => sourceFieldDescriptor(key, source)),
  labels: Object.fromEntries(
    Object.keys(sourceFields.value).map((key) => [key, labels.field(props.entity.key, key)]),
  ),
  filterCapabilities: {
    localFieldsOnly: true,
    maxDepth: 4,
    logicalOperators: ['and', 'or'],
    versionedExpressions: true,
  },
}));
const choices = computed<{ key: FieldRuleKey; label: string }[]>(() => [
  {
    key: 'visible',
    label: props.field.hidden ? translateUi('settingsShowIf') : translateUi('settingsHideIf'),
  },
  ...(props.computedField
    ? []
    : [
        {
          key: 'required' as const,
          label: props.field.required
            ? translateUi('settingsOptionalIf')
            : translateUi('settingsRequiredIf'),
        },
        {
          key: 'editable' as const,
          label:
            props.field.editability === 'read_only'
              ? translateUi('settingsEditableIf')
              : translateUi('settingsReadOnlyIf'),
        },
      ]),
]);
function validate(filters: Filter[]) {
  if (filters.length) validateFieldRule(filters, metadata.value.fields);
}
function change(key: FieldRuleKey, filters: Filter[]) {
  validate(filters);
  const rules = { ...props.field.rules };
  if (filters.length) rules[key] = filters;
  else delete rules[key];
  emit('change', rules);
}
</script>
<template>
  <section
    class="space-y-3 border-t border-default pt-4"
    :aria-label="uiText('settingsConditionalFieldRules')"
  >
    <h3 class="text-sm font-semibold">{{ uiText('settingsConditionalRules') }}</h3>
    <div
      v-for="choice in choices"
      :key="choice.key"
      class="flex flex-wrap items-center justify-between gap-2"
    >
      <div class="flex items-center gap-1">
        <FilterBuilder
          :label="choice.label"
          :metadata="metadata"
          :model-value="field.rules?.[choice.key] ?? []"
          :validate="validate"
          @update:model-value="change(choice.key, $event)"
        />
        <UButton
          v-if="field.rules?.[choice.key]"
          color="neutral"
          variant="ghost"
          icon="i-tabler-x"
          :aria-label="uiText('settingsDeleteConditionValue1', choice.label)"
          @click="change(choice.key, [])"
        />
      </div>
    </div>
  </section>
</template>
