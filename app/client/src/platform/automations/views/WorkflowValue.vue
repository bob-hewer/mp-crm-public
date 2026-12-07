<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { LocalizedError } from '@core/i18n/localized-error';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';

import { computed, inject, nextTick, onBeforeUnmount, ref, useSlots, watch } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import type { ReferenceOption, ValueType } from '../application/reference-options';
import { workflowValidationAttemptKey } from '../application/workflow-validation';
import {
  bindingError,
  bindingText,
  expressionBinding,
  workflowBinding,
  type WorkflowBinding,
} from '../application/workflow-expression';
import WorkflowExpression from './WorkflowExpression.vue';
const uiText = useUiText();
const props = defineProps<{
  modelValue: unknown;
  sources: ReferenceOption[];
  label: string;
  hideLabel?: boolean;
  placeholder?: string;
  textOnly?: boolean;
  structured?: boolean;
  expected?: ValueType;
  literalDefault?: unknown;
}>();
const emit = defineEmits<{ 'update:modelValue': [unknown]; invalid: [boolean] }>();
const slots = useSlots();
const expected = computed(
  () =>
    props.expected ??
    (props.textOnly ? { kind: 'text' } : props.structured ? { kind: 'json' } : undefined),
);
const attempted = inject(workflowValidationAttemptKey, ref(false));
const expressionEditor = ref<InstanceType<typeof WorkflowExpression>>();
const binding = computed(() => workflowBinding(props.modelValue));
type LiteralMode = 'text' | 'number' | 'boolean' | 'json';
function literalMode(value: unknown): LiteralMode {
  if (props.textOnly) return 'text';
  if (typeof value === 'number' || ['integer', 'number'].includes(expected.value?.kind ?? ''))
    return 'number';
  if (typeof value === 'boolean' || expected.value?.kind === 'boolean') return 'boolean';
  if (value !== null && typeof value === 'object' && !workflowBinding(value)) return 'json';
  return 'text';
}
const lastLiteralMode = ref(literalMode(props.modelValue));
const mode = computed(() => (binding.value ? 'expression' : lastLiteralMode.value));
const literalDraft = ref<unknown>(
  binding.value ? (props.literalDefault ?? null) : props.modelValue,
);
const dynamicDraft = ref<WorkflowBinding | undefined>(binding.value);
const expressionDraft = ref(binding.value ? bindingText(binding.value) : '');
let lastExpression = binding.value ? JSON.stringify(binding.value) : '';
watch(
  () => props.modelValue,
  (value) => {
    const current = workflowBinding(value);
    if (current) {
      dynamicDraft.value = current;
      if (JSON.stringify(current) !== lastExpression) expressionDraft.value = bindingText(current);
      lastExpression = JSON.stringify(current);
    } else {
      literalDraft.value = value;
      if (value != null) lastLiteralMode.value = literalMode(value);
    }
  },
);
function update(value: unknown) {
  emit('update:modelValue', value);
}
async function toggleExpression() {
  if (binding.value) {
    update(literalDraft.value);
    return;
  }
  if (!dynamicDraft.value) {
    dynamicDraft.value =
      typeof props.modelValue === 'string' && props.modelValue.includes('{{')
        ? expressionBinding(props.modelValue)
        : {
            $expr:
              typeof props.modelValue === 'string' &&
              ['decimal', 'currency'].includes(expected.value?.kind ?? '') &&
              /^-?\d+(?:\.\d+)?$/.test(props.modelValue)
                ? props.modelValue
                : props.modelValue !== null && typeof props.modelValue === 'object'
                  ? 'null'
                  : (JSON.stringify(props.modelValue) ?? 'null'),
          };
    expressionDraft.value = bindingText(dynamicDraft.value);
  }
  lastExpression = JSON.stringify(dynamicDraft.value);
  update(dynamicDraft.value);
  await nextTick();
  expressionEditor.value?.focus(true);
}
function changeExpression(value: string) {
  expressionDraft.value = value;
  const next = expressionBinding(value);
  lastExpression = JSON.stringify(next);
  update(next);
}
const json = ref('');
let lastJsonValue = '';
const numberError = ref('');
watch(
  () => JSON.stringify(props.modelValue),
  () => {
    const serialized = JSON.stringify(props.modelValue) ?? '';
    if (serialized !== lastJsonValue) json.value = props.modelValue == null ? '' : serialized;
    lastJsonValue = serialized;
    numberError.value = '';
  },
  { immediate: true },
);
function parsedJson(): unknown {
  if (!json.value.trim()) return null;
  const parsed: unknown = JSON.parse(json.value);
  if (parsed !== null && typeof parsed !== 'object')
    throw new LocalizedError('automationsEnterAJSONObjectOrArrayOr');
  return parsed;
}
const jsonError = computed(() => {
  if (mode.value !== 'json') return '';
  try {
    parsedJson();
    return '';
  } catch (reason) {
    return reason instanceof SyntaxError
      ? translateUi('automationsInvalidJSONCorrectTheFieldValue')
      : publicErrorDescription(reason);
  }
});
const error = computed(() => bindingError(props.modelValue, props.sources, expected.value));
const visibleError = computed(() =>
  attempted.value
    ? error.value || (mode.value === 'json' ? jsonError.value : '') || numberError.value
    : undefined,
);
const invalid = computed(
  () => !!error.value || (mode.value === 'json' && !!jsonError.value) || !!numberError.value,
);
watch(invalid, (value) => emit('invalid', value), { immediate: true });
onBeforeUnmount(() => emit('invalid', false));
function changeJson(value: string | number) {
  json.value = String(value);
  let parsed: unknown;
  try {
    parsed = parsedJson();
  } catch {
    return;
  }
  lastJsonValue = JSON.stringify(parsed) ?? '';
  update(parsed);
}
function literal(raw: unknown) {
  const value = String(raw ?? '');
  if (mode.value === 'number') {
    if (value === '') {
      update(null);
      return;
    }
    const number = Number(value);
    if (!Number.isFinite(number)) {
      numberError.value = translateUi('automationsEnterAFiniteNumber');
      return;
    }
    update(number);
  } else update(mode.value === 'boolean' ? value === 'true' : value);
}
</script>
<template>
  <div class="workflow-value min-w-0 space-y-1.5">
    <span v-if="!hideLabel" class="text-xs font-medium">{{ label }}</span>
    <WorkflowExpression
      v-if="binding"
      class="workflow-value-control"
      :class="{ 'workflow-value-text': textOnly }"
      :fx-label="uiText('automationsValue1Expression', label)"
      @toggle-expression="toggleExpression"
      ref="expressionEditor"
      :model-value="expressionDraft"
      :sources="sources"
      :expected="expected"
      :label="label"
      :placeholder="placeholder"
      :error="visibleError"
      @update:model-value="changeExpression"
      ><template #context="{ search }"><slot name="context" :search="search" /></template
    ></WorkflowExpression>
    <FieldSegments
      v-else
      class="workflow-value-control"
      :class="{ 'workflow-value-text': textOnly }"
      :aria-label="label"
    >
      <div v-if="slots.literal" class="workflow-value-literal">
        <slot name="literal" :value="modelValue" :update="update" />
      </div>
      <UTextarea
        v-else-if="mode === 'json'"
        :model-value="json"
        :aria-label="uiText('automationsJsonFieldLabel', label)"
        :placeholder="placeholder"
        variant="none"
        class="w-full resize-none font-mono"
        :rows="1"
        autoresize
        size="sm"
        @update:model-value="changeJson"
      />
      <USelect
        v-else-if="mode === 'boolean'"
        :aria-label="label"
        :model-value="modelValue == null ? undefined : String(modelValue)"
        :placeholder="placeholder"
        :items="[
          { value: 'true', label: uiText('yes') },
          { value: 'false', label: uiText('no') },
        ]"
        class="w-full"
        variant="none"
        size="sm"
        @update:model-value="literal"
        @keydown.delete.prevent="update(null)"
      />
      <UInput
        v-else-if="mode === 'number'"
        :aria-label="label"
        :placeholder="placeholder"
        type="number"
        step="any"
        :model-value="String(modelValue ?? '')"
        class="w-full"
        variant="none"
        size="sm"
        @update:model-value="literal"
      />
      <UTextarea
        v-else-if="mode === 'text'"
        :aria-label="label"
        :placeholder="placeholder"
        :model-value="String(modelValue ?? '')"
        :rows="1"
        autoresize
        class="w-full resize-none"
        variant="none"
        size="md"
        @update:model-value="literal"
      />
      <template #actions-start>
        <ExpressionToggle
          :label="uiText('automationsValue1Expression', label)"
          @click="toggleExpression"
        />
      </template>
    </FieldSegments>
    <p v-if="visibleError" role="alert" class="text-sm text-error">{{ visibleError }}</p>
  </div>
</template>

<style scoped>
.workflow-value-control :deep(.field-segments__value > [data-slot='root']) {
  display: flex;
  min-height: var(--workflow-input-height, 32px);
  height: 100%;
}
.workflow-value-control :deep(.field-segments__value > [data-slot='root'] > :is(input, textarea)) {
  min-height: var(--workflow-input-height, 32px);
  border-radius: 0;
  outline: none;
  box-shadow: none;
}
.workflow-value-text {
  --workflow-input-height: 30px;
}
.workflow-value-text :deep(textarea),
.workflow-value-text :deep([data-expression-preview]) {
  padding: 5px 9px;
}
.workflow-value-literal :deep(input:not([type='checkbox']):not([type='radio'])),
.workflow-value-literal :deep(textarea),
.workflow-value-literal :deep(button[role='combobox']) {
  border: 0;
  border-radius: 0;
  box-shadow: none;
  outline: none;
}
</style>
