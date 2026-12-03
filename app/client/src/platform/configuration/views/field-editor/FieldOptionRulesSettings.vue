<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import USelect from '@nuxt/ui/components/Select.vue';
import FilterBuilder from '@core/filters/FilterBuilder.vue';
import OptionPillMenu from '@core/ui/OptionPillMenu.vue';
import type { ConditionMetadata } from '@core/filters/condition-types';
import { useLabels } from '@core/i18n/use-labels';
import { enumOptions } from '@core/fields/handlers/enum-handler';
import type { Filter } from '@core/records/contracts';
import type { ConfigurationBundle, EntitySource, FieldSource } from '../../application/contracts';
import type { CatalogSource } from '../../application/catalogs';
import { sourceFieldDescriptor } from '../../application/source-field-descriptor';
import { readableSourceFields } from '../../application/source-field-catalogue';
import { relationEndpointRows } from '../../application/relation-authoring';
const uiText = useUiText();
interface OptionRule {
  conditions: Filter[];
  optionKeys: string[];
  input: 'current' | 'persisted';
}
const props = defineProps<{
  entity: EntitySource;
  bundle: ConfigurationBundle;
  field: FieldSource;
  catalogs: readonly CatalogSource[];
  envelopeFields?: Readonly<Record<string, FieldSource>>;
}>();
const emit = defineEmits<{ change: [config: Record<string, unknown>] }>();
const labels = useLabels();
const sourceFields = computed(() => readableSourceFields(props.entity, props.envelopeFields));
const rules = computed<OptionRule[]>(() =>
  Array.isArray(props.field.config?.['optionRules'])
    ? (props.field.config['optionRules'] as OptionRule[])
    : [],
);
const options = computed(() =>
  enumOptions(sourceFieldDescriptor('', props.field, props.catalogs).config),
);
const metadata = computed<ConditionMetadata>(() => ({
  key: props.entity.key,
  fields: Object.entries(sourceFields.value)
    .filter(
      ([, source]) =>
        !source.archived &&
        !source.deleted &&
        source.formula?.enabled !== true &&
        !['lookup', 'rollup', 'image', 'attachments', 'rich_text', 'json'].includes(source.type),
    )
    .map(([key, source]) => sourceFieldDescriptor(key, source, props.catalogs)),
  relations: relationEndpointRows(props.bundle, props.entity.key).flatMap((row) =>
    row.field && !row.relation.archived
      ? [
          {
            sourceObject: row.ownerKey,
            key: row.key,
            field: row.field,
            kind: row.relation.kind,
            direction: row.reverse ? ('reverse' as const) : ('forward' as const),
            relatedObjects: row.relatedObjects,
            cardinality: row.many ? ('many' as const) : ('one' as const),
          },
        ]
      : [],
  ),
  labels: Object.fromEntries(
    Object.keys(sourceFields.value).map((key) => [key, labels.field(props.entity.key, key)]),
  ),
}));
function save(next: OptionRule[]) {
  emit('change', { ...props.field.config, optionRules: next });
}
function update(index: number, patch: Partial<OptionRule>) {
  save(rules.value.map((rule, position) => (position === index ? { ...rule, ...patch } : rule)));
}
function move(index: number, delta: number) {
  const target = index + delta;
  if (target < 0 || target >= rules.value.length) return;
  const next = [...rules.value];
  const [rule] = next.splice(index, 1);
  if (rule) {
    next.splice(target, 0, rule);
    save(next);
  }
}
</script>
<template>
  <section
    class="grid gap-3 border-t border-default pt-4"
    :aria-label="uiText('settingsAvailableOptions')"
  >
    <h3 class="text-sm font-semibold">{{ uiText('settingsAvailableOptions') }}</h3>
    <p class="text-sm text-muted">
      {{ uiText('settingsRulesAreCheckedInOrderTheFirst') }}
    </p>
    <div
      v-for="(rule, index) in rules"
      :key="index"
      class="grid gap-3 rounded-md border border-default p-3"
      :aria-label="uiText('settingsOptionRuleValue1', index + 1)"
    >
      <div class="flex flex-wrap items-center gap-2">
        <span class="text-sm font-medium">{{ index + 1 }}.</span>
        <USelect
          :model-value="rule.input ?? 'current'"
          :items="[
            { value: 'current', label: uiText('settingsCurrentValues') },
            { value: 'persisted', label: uiText('settingsSavedValues') },
          ]"
          :aria-label="uiText('settingsContextOfRuleValue1', index + 1)"
          @update:model-value="
            update(index, { input: $event === 'persisted' ? 'persisted' : 'current' })
          "
        />
        <FilterBuilder
          :metadata="metadata"
          :model-value="rule.conditions"
          :label="uiText('settingsConditionsForRuleValue1', index + 1)"
          @update:model-value="update(index, { conditions: $event })"
        />
        <div class="ml-auto flex gap-1">
          <UButton
            color="neutral"
            variant="ghost"
            size="xs"
            icon="i-tabler-arrow-up"
            :disabled="index === 0"
            :aria-label="uiText('settingsMoveRuleValue1Up', index + 1)"
            @click="move(index, -1)"
          />
          <UButton
            color="neutral"
            variant="ghost"
            size="xs"
            icon="i-tabler-arrow-down"
            :disabled="index === rules.length - 1"
            :aria-label="uiText('settingsMoveRuleValue1Down', index + 1)"
            @click="move(index, 1)"
          />
          <UButton
            color="neutral"
            variant="ghost"
            size="xs"
            icon="i-tabler-trash"
            :aria-label="uiText('settingsDeleteRuleValue1', index + 1)"
            @click="save(rules.filter((_, position) => position !== index))"
          />
        </div>
      </div>
      <OptionPillMenu
        :options="options"
        :values="rule.optionKeys"
        multiple
        :label="uiText('settingsAllowedOptionsForRuleValue1', index + 1)"
        :placeholder="uiText('settingsNoOptions')"
        @change="update(index, { optionKeys: $event })"
      />
      <p v-if="!rule.conditions.length" class="text-xs text-muted">
        {{ uiText('settingsARuleWithoutConditionsAlwaysMatchesSubsequent') }}
      </p>
    </div>
    <UButton
      color="neutral"
      variant="outline"
      icon="i-tabler-plus"
      class="justify-self-start"
      @click="
        save([
          ...rules,
          {
            conditions: [],
            optionKeys: options.filter((item) => item.active !== false).map((item) => item.key),
            input: 'current',
          },
        ])
      "
      >{{ uiText('settingsAddOptionRule') }}</UButton
    >
  </section>
</template>
