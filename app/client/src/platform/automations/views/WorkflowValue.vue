<script setup lang="ts">
import { translateUi, useUiText } from '@core/i18n/ui-text';
import { LocalizedError } from '@core/i18n/localized-error';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';

import { computed, inject, nextTick, onBeforeUnmount, ref, useSlots, watch } from 'vue';
import USelect from '@nuxt/ui/components/Select.vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import FieldTextarea from '@core/fields/FieldTextarea.vue';
import NumericInput from '@core/fields/views/NumericInput.vue';
import FieldTheme from '@core/fields/FieldTheme.vue';
import type { FieldSize } from '@core/fields/field-theme';
import ExpressionToggle from '@core/ui/ExpressionToggle.vue';
import FieldSegments from '@core/ui/FieldSegments.vue';
import type { ExpressionMenuItem } from '@core/ui/expression-menu';
import type { ReferenceOption, ValueType } from '../application/reference-options';
import { workflowValidationAttemptKey } from '../application/workflow-validation';
import {
  bindingError,
  bindingText,
  expressionBinding,
  workflowBinding,
  workflowBindingVersion,
  type WorkflowBinding,
} from '../application/workflow-expression';
import WorkflowExpression from './WorkflowExpression.vue';
const uiText = useUiText();
defineOptions({ inheritAttrs: false });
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
  literalError?: string;
  menuItems?: ExpressionMenuItem[];
  size?: FieldSize;
}>();
const emit = defineEmits<{ 'update:modelValue': [unknown]; invalid: [boolean] }>();
const slots = useSlots();
const expected = computed(
  () =>
    props.expected ??
    (props.textOnly ? { kind: 'text' } : props.structured ? { kind: 'json' } : undefined),
);
const attempted = inject(workflowValidationAttemptKey, ref(false));
const valueControl = ref<HTMLElement>();
const expressionEditor = ref<InstanceType<typeof WorkflowExpression>>();
const binding = computed(() => workflowBinding(props.modelValue));
type LiteralMode = 'text' | 'number' | 'boolean' | 'json';
function literalMode(value: unknown): LiteralMode {
  if (props.textOnly) return 'text';
  if (
    typeof value === 'number' ||
    ['integer', 'number', 'decimal', 'currency'].includes(expected.value?.kind ?? '')
  )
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
    await nextTick();
    valueControl.value?.querySelector<HTMLButtonElement>('.workflow-fx-segment')?.focus();
    return;
  }
  if (!dynamicDraft.value) {
    dynamicDraft.value =
      typeof props.modelValue === 'string' && props.modelValue.includes('{{')
        ? expressionBinding(props.modelValue, 2)
        : {
            $expr: {
              source:
                typeof props.modelValue === 'string' &&
                ['decimal', 'currency'].includes(expected.value?.kind ?? '') &&
                /^-?\d+(?:\.\d+)?$/.test(props.modelValue)
                  ? props.modelValue
                  : props.modelValue !== null && typeof props.modelValue === 'object'
                    ? 'null'
                    : (JSON.stringify(props.modelValue) ?? 'null'),
              version: 2,
            },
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
  const next = expressionBinding(value, workflowBindingVersion(dynamicDraft.value));
  dynamicDraft.value = next;
  lastExpression = JSON.stringify(next);
  update(next);
}
const json = ref(literalDraft.value == null ? '' : JSON.stringify(literalDraft.value));
const numberDraft = ref(String(literalDraft.value ?? ''));
const exactNumber = computed(() => ['decimal', 'currency'].includes(expected.value?.kind ?? ''));
let lastLiteralValue = JSON.stringify(literalDraft.value);
const numberError = ref('');
watch(
  () => props.modelValue,
  (value) => {
    if (workflowBinding(value)) return;
    const serialized = JSON.stringify(value);
    if (serialized === lastLiteralValue) return;
    lastLiteralValue = serialized;
    json.value = value == null ? '' : serialized;
    numberDraft.value = String(value ?? '');
    numberError.value = '';
  },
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
    ? error.value ||
      (!binding.value && props.literalError) ||
      (mode.value === 'json' ? jsonError.value : mode.value === 'number' ? numberError.value : '')
    : undefined,
);
const invalid = computed(
  () =>
    !!error.value ||
    (mode.value === 'json' && !!jsonError.value) ||
    (mode.value === 'number' && !!numberError.value),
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
  lastLiteralValue = JSON.stringify(parsed);
  update(parsed);
}
function updateNumber(value: string | number | null) {
  lastLiteralValue = JSON.stringify(value);
  numberError.value = '';
  update(value);
}
function literal(raw: unknown) {
  const value = String(raw ?? '');
  if (mode.value === 'number') {
    numberDraft.value = value;
    if (value === '') {
      updateNumber(null);
      return;
    }
    if (exactNumber.value) {
      if (/^-?(?:\d+(?:[.,]\d+)?|[.,]\d+)$/.test(value)) {
        updateNumber(value.replace(',', '.'));
      } else numberError.value = translateUi('automationsEnterAFiniteNumber');
      return;
    }
    const number = Number(value.replace(',', '.'));
    if (
      !Number.isFinite(number) ||
      (expected.value?.kind === 'integer' && !Number.isSafeInteger(number))
    ) {
      numberError.value = translateUi('automationsEnterAFiniteNumber');
      return;
    }
    updateNumber(number);
  } else update(mode.value === 'boolean' ? value === 'true' : value);
}
</script>
<template>
  <FieldTheme :size="size">
    <div ref="valueControl" class="workflow-value min-w-0" v-bind="$attrs">
      <UFormField :label="hideLabel ? undefined : label" :size="size" :error="visibleError">
        <WorkflowExpression
          v-if="binding"
          :size="size"
          :fx-label="uiText('automationsValue1Expression', label)"
          @toggle-expression="toggleExpression"
          ref="expressionEditor"
          :model-value="expressionDraft"
          :sources="sources"
          :menu-items="menuItems"
          :expected="expected"
          :label="label"
          :placeholder="placeholder"
          :error="visibleError"
          @update:model-value="changeExpression"
        />
        <slot
          v-else-if="slots['segmented-literal']"
          name="segmented-literal"
          :value="modelValue"
          :update="update"
          :fx-label="uiText('automationsValue1Expression', label)"
          :toggle-expression="toggleExpression"
          :invalid="Boolean(visibleError)"
        />
        <FieldSegments v-else :size="size" :aria-label="label" :invalid="Boolean(visibleError)">
          <slot v-if="slots.literal" name="literal" :value="modelValue" :update="update" />
          <FieldTextarea
            v-else-if="mode === 'json'"
            :model-value="json"
            :aria-label="uiText('automationsJsonFieldLabel', label)"
            :placeholder="placeholder"
            class="w-full resize-none font-mono"
            :rows="1"
            autoresize
            :size="size"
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
            :size="size"
            @update:model-value="literal"
            @keydown.delete.prevent="update(null)"
          />
          <NumericInput
            v-else-if="mode === 'number'"
            :aria-label="label"
            :placeholder="placeholder"
            :mode="expected?.kind === 'integer' ? 'integer' : 'decimal'"
            :model-value="numberDraft"
            class="w-full"
            :size="size"
            @update:model-value="literal"
          />
          <FieldTextarea
            v-else-if="mode === 'text'"
            :aria-label="label"
            :placeholder="placeholder"
            :model-value="String(modelValue ?? '')"
            :rows="1"
            autoresize
            class="w-full resize-none"
            :size="size"
            @update:model-value="literal"
          />
          <template #fx>
            <ExpressionToggle
              :label="uiText('automationsValue1Expression', label)"
              @click="toggleExpression"
            />
          </template>
        </FieldSegments>
      </UFormField>
    </div>
  </FieldTheme>
</template>
