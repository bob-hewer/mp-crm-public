<script setup lang="ts">
import { computed, ref, useId } from 'vue';
import UFormField from '@nuxt/ui/components/FormField.vue';
import ExpressionInput from '@core/ui/ExpressionInput.vue';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { useLabels } from '@core/i18n/use-labels';
import { formulaFunctions, parseFormula } from '@core/formulas/expression-parser';
import {
  expressionProgramText,
  expressionSourceText,
  type ExpressionSource,
} from '@core/formulas/expression-source';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
const props = defineProps<{
  modelValue: ExpressionSource;
  fields: readonly { value: string; label: string }[];
  error?: string;
  disabled?: boolean;
}>();
const emit = defineEmits<{ 'update:modelValue': [value: string] }>();
const { t } = useLabels();
const editor = ref<InstanceType<typeof ExpressionInput>>();
const statusId = useId();
const source = computed(() => expressionSourceText(props.modelValue));

const functions = Object.keys(formulaFunctions);
const keywords = ['let', 'const', 'if', 'else', 'return', 'true', 'false', 'null'] as const;
const errorMessage = computed(() => {
  if (props.error) return props.error;
  try {
    parseFormula(expressionProgramText(props.modelValue));
    return undefined;
  } catch (error) {
    return publicErrorDescription(error);
  }
});
function focusLabel(event: MouseEvent) {
  if (event.target instanceof Element && event.target.closest('label[data-slot="label"]'))
    editor.value?.focus();
}
</script>

<template>
  <div class="space-y-2">
    <UFormField :label="t('expression')" size="md" @click="focusLabel">
      <FieldErrorTooltip v-slot="{ describedBy }" :error="errorMessage">
        <ExpressionInput
          ref="editor"
          raw
          tagged
          allow-template-text
          :model-value="source"
          :choices="fields"
          :functions="functions"
          :keywords="keywords"
          :label="t('expression')"
          :accessible-label="t('expression')"
          :error="errorMessage"
          :described-by="describedBy ?? statusId"
          :disabled="disabled"
          :max-length="4096"
          @update:model-value="emit('update:modelValue', $event)"
        />
      </FieldErrorTooltip>
    </UFormField>
    <p
      :id="statusId"
      class="text-xs text-muted"
      :class="{ invisible: errorMessage }"
      :aria-hidden="Boolean(errorMessage)"
    >
      {{ t('syntaxValid') }}
    </p>
    <p class="text-xs text-muted">{{ t('formulaHelp') }}</p>
  </div>
</template>
