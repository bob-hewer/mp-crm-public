<script setup lang="ts">
import { computed, nextTick, useTemplateRef } from 'vue';
import DynamicValueMenu from '@core/filters/DynamicValueMenu.vue';
import ConditionValue from '@core/filters/ConditionValue.vue';
import { compileFilters, type FilterDraft } from '@core/filters/filter-draft';
import type { FieldDescriptor, ObjectDescriptor } from '@core/metadata/contracts';
import { fieldsPort } from '@core/runtime/ports';
import { requireInjection } from '@core/runtime/injection';
import { useLabels } from '@core/i18n/use-labels';
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import { fieldType, type ReferenceOption, type ValueType } from '../application/reference-options';
import { workflowBinding, type WorkflowBinding } from '../application/workflow-expression';
import WorkflowValue from './WorkflowValue.vue';

const props = defineProps<{
  modelValue: FilterDraft<WorkflowBinding>;
  object: ObjectDescriptor;
  field: FieldDescriptor;
  sources: ReferenceOption[];
}>();
const emit = defineEmits<{
  'update:modelValue': [FilterDraft<WorkflowBinding>];
  invalid: [boolean];
}>();
const labels = useLabels();
const runtime = requireInjection(fieldsPort);
const literal = useTemplateRef('literal');
const expected = computed<ValueType>(() => {
  const type = fieldType(props.field, props.object);
  const many = ['in', 'not_in'].includes(props.modelValue.op);
  return ['record_id', 'relation'].includes(type.kind)
    ? { ...type, many }
    : many
      ? { ...type, many: true }
      : type;
});
const value = computed(() => {
  if (props.modelValue.binding) return props.modelValue.binding;
  try {
    const [filter] = compileFilters(
      [props.modelValue],
      props.object,
      runtime,
      labels.timeZone.value,
      labels.locale.value,
      workflowBinding,
    );
    return filter && 'value' in filter ? filter.value : undefined;
  } catch {
    return undefined;
  }
});
function change(value: unknown) {
  const binding = workflowBinding(value);
  emit('update:modelValue', {
    ...props.modelValue,
    binding,
    ...(binding ? { dynamic: undefined, sourceField: undefined } : {}),
  });
}
async function toggleLiteralFx(toggleExpression: () => Promise<void>) {
  if (!props.modelValue.dynamic) {
    await toggleExpression();
    return;
  }
  emit('update:modelValue', {
    ...props.modelValue,
    dynamic: undefined,
    sourceField: undefined,
  });
  await nextTick();
  literal.value?.focusFx();
}
</script>
<template>
  <DynamicValueMenu
    v-slot="{ items }"
    context-only
    :metadata="object"
    :field="field"
    :operator="modelValue.op"
    @change="
      emit('update:modelValue', {
        ...modelValue,
        dynamic: $event,
        binding: undefined,
        sourceField: undefined,
      })
    "
  >
    <WorkflowValue
      hide-label
      :model-value="value"
      :sources="sources"
      :expected="expected"
      :menu-items="items"
      :label="labels.field(object.key, field.key)"
      @update:model-value="change"
      @invalid="emit('invalid', $event)"
    >
      <template #segmented-literal="{ fxLabel, toggleExpression, invalid }">
        <ConditionValue
          external-expression
          ref="literal"
          :invalid="invalid"
          :model-value="modelValue"
          :metadata="object"
          :field="field"
          @update:model-value="emit('update:modelValue', $event)"
        >
          <template #fx>
            <ExpressionToggle
              :active="Boolean(modelValue.dynamic)"
              :label="fxLabel"
              @click="toggleLiteralFx(toggleExpression)"
            />
          </template>
        </ConditionValue>
      </template>
    </WorkflowValue>
  </DynamicValueMenu>
</template>
