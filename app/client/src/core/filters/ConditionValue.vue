<script setup lang="ts" generic="TBinding = never">
import { useUiText } from '@core/i18n/ui-text';
import { expressionSourceText } from '@core/formulas/expression-source';
import { computed, nextTick, onBeforeUnmount, ref } from 'vue';
import UInput from '@nuxt/ui/components/Input.vue';
import ArrayEditor from '@core/fields/views/ArrayEditor.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import { conditionRelation, conditionValueField, isTextConditionOperator } from './condition-types';
import { Temporal } from 'temporal-polyfill';
import type { FieldDescriptor } from '@core/metadata/contracts';
import type { ConditionMetadata, ConditionSourceField } from './condition-types';
import { fieldsPort, sessionPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import type { FilterDraft } from './filter-draft';
import { contextLabels } from './dynamic-value';
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import DynamicValueMenu from './DynamicValueMenu.vue';
import RelationFilterInput from './RelationFilterInput.vue';
import TaskCatalogFilterValue from './TaskCatalogFilterValue.vue';
const uiText = useUiText();
const props = defineProps<{
  metadata: ConditionMetadata;
  field: FieldDescriptor;
  sourceFields?: ConditionSourceField[];
  externalExpression?: boolean;
  invalid?: boolean;
}>();
const slots = defineSlots<{ fx?: () => unknown }>();
const row = defineModel<FilterDraft<TBinding>>({ required: true });
const control = ref<HTMLElement>();
const expression = ref<InstanceType<typeof DynamicValueMenu>>();
const showFx = computed(
  () =>
    Boolean(slots.fx) ||
    (!props.externalExpression && props.metadata.filterCapabilities?.dynamicValues !== false),
);
function focusFx() {
  control.value?.querySelector<HTMLButtonElement>('.workflow-fx-segment')?.focus();
}
defineExpose({ focusFx });
async function toggleExpression() {
  row.value.dynamic = row.value.dynamic ? undefined : { $expr: '' };
  row.value.sourceField = undefined;
  await nextTick();
  if (expression.value) expression.value.focus();
  else focusFx();
}
const runtime = requireInjection(fieldsPort);
const session = requireInjection(sessionPort);
const labels = useLabels();
const clock = ref(Date.now());
const timer = setInterval(() => {
  clock.value = Date.now();
}, 1000);
onBeforeUnmount(() => clearInterval(timer));
const sourceLabel = computed(() => {
  const value = row.value.dynamic;
  if (!value) return undefined;
  if ('$expr' in value) return expressionSourceText(value.$expr);
  if ('$context' in value) {
    if (value.$context === 'current_user') {
      const current = session.coordinator.current();
      return current?.authenticated
        ? String(
            current.user.values['displayName'] ??
              current.user.values['name'] ??
              current.user.values['email'] ??
              current.user.id,
          )
        : contextLabels.current_user;
    }
    if (value.$context === 'current_record') return contextLabels.current_record;
    const now = Temporal.Instant.fromEpochMilliseconds(clock.value).toZonedDateTimeISO(
      value.timeZone ?? labels.timeZone.value,
    );
    if (value.$context === 'current_year') return String(now.year);
    return value.$context === 'current_date'
      ? now.toPlainDate().toString()
      : now.toPlainDateTime().toString({ smallestUnit: 'second' });
  }
  const anchor = props.sourceFields?.find((field) => field.value === value.$field);
  if (anchor && !value.$scope) return `${anchor.label} · ${value.$field}`;
  const [relation, field] = value.$field.split('.');
  return field
    ? `${labels.field(props.metadata.key, relation!)} — ${value.$object ? labels.field(value.$object, field) : field} · ${value.$field}`
    : `${labels.field(props.metadata.key, value.$field)} · ${value.$field}`;
});
const editableOperand = computed(() => {
  const value = row.value.dynamic;
  return (
    !props.externalExpression &&
    value &&
    ('$expr' in value ||
      ('$field' in value &&
        !value.$object &&
        (value.$scope === 'record' ||
          props.metadata.filterCapabilities?.localFieldsOnly ||
          !props.sourceFields?.some((item) => item.value === value.$field))))
  );
});
const relation = computed(() => conditionRelation(props.metadata, props.field));
const membership = computed(() => ['in', 'not_in'].includes(row.value.op));
const enumSet = computed(() => ({
  ...props.field,
  computed: false,
  type: 'multi_enum',
  resultType: 'multi_enum',
  config: { ...props.field.config, allowCustomOptions: false },
}));
const nativeField = computed(() => {
  const field = conditionValueField(props.field);
  return { ...field, required: false, config: { ...field.config, allowCustomOptions: false } };
});
const arrayField = computed(() => ({
  ...nativeField.value,
  computed: false,
  type:
    ({ url: 'multi_url', email: 'multi_email', phone: 'multi_phone' } as Record<string, string>)[
      nativeField.value.resultType
    ] ?? 'string_array',
  resultType:
    ({ url: 'multi_url', email: 'multi_email', phone: 'multi_phone' } as Record<string, string>)[
      nativeField.value.resultType
    ] ?? 'string_array',
}));
const typedArray = computed(
  () =>
    membership.value &&
    !['enum', 'short_text', 'long_text', 'url'].includes(nativeField.value.resultType),
);
const taskCatalog = computed(
  () =>
    props.metadata.key === 'Task' &&
    ['boardId', 'stageId', 'typeId'].includes(props.field.key) &&
    ['eq', 'ne', 'in', 'not_in'].includes(row.value.op),
);
const multiEnum = computed(
  () =>
    (membership.value && props.field.resultType === 'enum') ||
    nativeField.value.resultType === 'multi_enum',
);
const array = computed(
  () =>
    (membership.value && props.field.resultType !== 'enum') ||
    ['string_array', 'multi_url'].includes(nativeField.value.resultType),
);
const operandArray = computed(() => (membership.value ? arrayField.value : nativeField.value));
</script>
<template>
  <div ref="control" class="condition-value min-w-0">
    <DynamicValueMenu
      v-if="editableOperand"
      ref="expression"
      :metadata="metadata"
      :field="field"
      :operator="row.op"
      :value="row.dynamic"
      :source-fields="sourceFields"
      :fx-label="uiText('filtersInsertValue')"
      @toggle-expression="toggleExpression"
      @change="row.dynamic = $event"
    />
    <RelationFilterInput
      v-else-if="relation"
      :metadata="metadata"
      :field="field"
      :relation="relation"
      :operator="row.op"
      v-model="row.input"
      :disabled="Boolean(row.dynamic)"
      :invalid="invalid"
      :substitution-label="row.dynamic ? sourceLabel : undefined"
    >
      <template v-if="showFx" #fx>
        <slot name="fx">
          <ExpressionToggle
            :active="Boolean(row.dynamic)"
            :label="uiText('filtersInsertValue')"
            @click="toggleExpression"
          />
        </slot>
      </template>
    </RelationFilterInput>
    <ArrayEditor
      v-else-if="!taskCatalog && array"
      segmented
      :options-purpose="membership ? undefined : 'filter'"
      :field="operandArray"
      :element-field="typedArray ? nativeField : undefined"
      :input="String(row.input) || '[]'"
      :disabled="Boolean(row.dynamic)"
      :invalid="invalid"
      :substitution-label="row.dynamic ? sourceLabel : undefined"
      @change="row.input = $event"
    >
      <template v-if="showFx" #fx>
        <slot name="fx">
          <ExpressionToggle
            :active="Boolean(row.dynamic)"
            :label="uiText('filtersInsertValue')"
            @click="toggleExpression"
          />
        </slot>
      </template>
    </ArrayEditor>
    <component
      v-else-if="!taskCatalog && multiEnum"
      :is="runtime.resolve(membership ? enumSet : nativeField).edit"
      segmented
      options-purpose="filter"
      :field="membership ? enumSet : nativeField"
      :input="row.dynamic ? (sourceLabel ?? '') : row.input"
      :disabled="Boolean(row.dynamic)"
      :invalid="invalid"
      :substitution-label="row.dynamic ? sourceLabel : undefined"
      @change="row.input = $event"
    >
      <template v-if="showFx" #fx>
        <slot name="fx">
          <ExpressionToggle
            :active="Boolean(row.dynamic)"
            :label="uiText('filtersInsertValue')"
            @click="toggleExpression"
          />
        </slot>
      </template>
    </component>
    <FieldSegments v-else input :invalid="invalid">
      <UInput
        v-if="row.dynamic"
        :model-value="sourceLabel"
        disabled
        variant="none"
        class="w-full"
      />
      <TaskCatalogFilterValue
        v-else-if="taskCatalog"
        v-model="row.input"
        :field="field.key"
        :multiple="membership"
      />
      <UInput
        v-else-if="isTextConditionOperator(row.op)"
        :model-value="String(row.input)"
        :placeholder="uiText('filtersSearchByTextFragment')"
        variant="none"
        class="w-full"
        @update:model-value="row.input = String($event)"
      />
      <component
        v-else
        :is="runtime.resolve(nativeField).edit"
        options-purpose="filter"
        :field="nativeField"
        :input="row.input"
        @change="row.input = $event"
      />
      <template v-if="showFx" #fx>
        <slot name="fx">
          <ExpressionToggle
            :active="Boolean(row.dynamic)"
            :label="uiText('filtersInsertValue')"
            @click="toggleExpression"
          />
        </slot>
      </template>
    </FieldSegments>
  </div>
</template>

<style scoped>
/* Filter actions follow the temporal segments in flow. */
.condition-value :deep(.field-temporal-control[data-slot='base']) {
  min-height: var(--field-segments-content-height);
  align-items: center;
  padding-block: 0;
  padding-inline-end: calc(var(--spacing) * 2);
}
</style>
