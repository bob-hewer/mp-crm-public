<script setup lang="ts">
import { computed, ref } from 'vue';
import ExpressionInput from '@core/ui/ExpressionInput.vue';
import type { FieldSize } from '@core/fields/field-theme';
import type { ExpressionMenuItem } from '@core/ui/expression-menu';
import { compatible } from '@core/formulas/binding-types';
import {
  referenceExpression,
  expressionPreview,
  workflowExpressionFunctions,
} from '../application/workflow-expression';
import {
  expressionSources,
  type ReferenceOption,
  type ValueType,
} from '../application/reference-options';
const props = defineProps<{
  modelValue: string;
  sources: ReferenceOption[];
  label: string;
  placeholder?: string;
  error?: string;
  expected?: ValueType;
  fxLabel?: string;
  menuItems?: ExpressionMenuItem[];
  size?: FieldSize;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string]; 'toggle-expression': [] }>();
const editor = ref<InstanceType<typeof ExpressionInput>>();
const choices = computed(() =>
  expressionSources(props.sources, props.expected).map((item) => ({
    ...item,
    insertion: referenceExpression(item.value),
  })),
);
const functions = computed(() =>
  ['record_id', 'relation'].includes(props.expected?.kind ?? '')
    ? ['coalesce']
    : workflowExpressionFunctions,
);
defineExpose({ focus: (all?: boolean) => editor.value?.focus(all) });
</script>
<template>
  <ExpressionInput
    ref="editor"
    tagged
    :size="size"
    :fx-label="fxLabel"
    @toggle-expression="emit('toggle-expression')"
    :allow-template-text="!expected || compatible({ kind: 'text' }, expected)"
    :model-value="modelValue"
    :choices="choices"
    :menu-items="menuItems"
    :preview="expressionPreview(modelValue, sources)"
    :label="label"
    :placeholder="placeholder"
    :error="error"
    :functions="functions"
    @update:model-value="emit('update:modelValue', $event)"
  />
</template>
