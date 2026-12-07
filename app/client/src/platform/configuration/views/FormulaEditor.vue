<script setup lang="ts">
import { useUiText } from '@core/i18n/ui-text';
import { computed, nextTick, ref, useId } from 'vue';
import ExpressionSourcePicker from '@core/ui/ExpressionSourcePicker.vue';
import { useLabels } from '@core/i18n/use-labels';
import { formulaFunctions, parseFormula } from '@core/formulas/expression-parser';
import {
  expressionProgramText,
  expressionSourceText,
  type ExpressionSource,
} from '@core/formulas/expression-source';
import FieldErrorTooltip from '@core/ui/FieldErrorTooltip.vue';
import { publicErrorDescription } from '@core/ui/notification-diagnostics';
const uiText = useUiText();
type FieldChoice = { value: string; label: string };
type FunctionChoice = { value: string; signature: string };
type Suggestion = {
  value: string;
  label: string;
  kind: 'field' | 'function' | 'keyword';
  caretBack?: number;
};
const suggestionKindLabels: Record<Suggestion['kind'], string> = {
  field: 'formulaSuggestionField',
  function: 'formulaSuggestionFunction',
  keyword: 'formulaSuggestionKeyword',
};

const props = defineProps<{
  modelValue: ExpressionSource;
  fields: readonly FieldChoice[];
  error?: string;
}>();
const emit = defineEmits<{
  'update:modelValue': [value: string];
}>();
const { t } = useLabels();
const source = computed(() => expressionSourceText(props.modelValue));
const expressionId = useId();
const statusId = useId();
const textarea = ref<HTMLTextAreaElement>();
const fieldChoice = ref<string>();
const functionChoice = ref<string>();
const token = ref('');
const tokenStart = ref(0);
const suggestionsOpen = ref(false);
const selected = ref(0);

const signatures: Readonly<Record<string, string>> = {
  elapsedSeconds: 'elapsedSeconds(datetime) → duration',
  concat: 'concat(text, …) → text',
  lower: 'lower(text) → text',
  upper: 'upper(text) → text',
  trim: 'trim(text) → text',
  length: 'length(text | array) → integer',
  coalesce: 'coalesce(value, fallback, …) → value',
  abs: 'abs(number) → number',
  round: 'round(number, places?) → number',
  floor: 'floor(number) → integer',
  ceil: 'ceil(number) → integer',
  min: 'min(number, …) → number',
  max: 'max(number, …) → number',
  contains: 'contains(text, part) → boolean',
  startsWith: 'startsWith(text, prefix) → boolean',
  endsWith: 'endsWith(text, suffix) → boolean',
  left: 'left(text, count) → text',
  right: 'right(text, count) → text',
};
const functions: readonly FunctionChoice[] = Object.keys(formulaFunctions).map((value) => ({
  value,
  signature: signatures[value] ?? value,
}));
const keywords = ['let', 'const', 'if', 'else', 'return', 'true', 'false', 'null'] as const;

const fieldItems = computed(() => props.fields);
const functionItems = functions.map((item) => ({ value: item.value, label: item.signature }));
const suggestions = computed<Suggestion[]>(() => {
  const query = token.value.toLocaleLowerCase();
  const fieldSuggestions = props.fields
    .filter(
      (field) => !query || `${field.label} ${field.value}`.toLocaleLowerCase().includes(query),
    )
    .map((field) => ({
      value: field.value,
      label: `${field.label} · ${field.value}`,
      kind: 'field' as const,
    }));
  const functionSuggestions = functions
    .filter(
      (item) => !query || `${item.value} ${item.signature}`.toLocaleLowerCase().includes(query),
    )
    .map((item) => ({
      value: `${item.value}()`,
      label: item.signature,
      kind: 'function' as const,
      caretBack: 1,
    }));
  const keywordSuggestions = keywords
    .filter((item) => !query || item.startsWith(query))
    .map((item) => ({ value: item, label: item, kind: 'keyword' as const }));
  return [...fieldSuggestions, ...functionSuggestions, ...keywordSuggestions].slice(0, 30);
});
const errorMessage = computed(() => {
  if (props.error) return props.error;
  try {
    parseFormula(expressionProgramText(props.modelValue));
    return undefined;
  } catch (error) {
    return publicErrorDescription(error);
  }
});

function currentCursor(): number {
  return textarea.value?.selectionStart ?? source.value.length;
}

async function insertAtCursor(value: string, replaceToken = false, caretBack = 0) {
  const position = currentCursor();
  const start = replaceToken ? tokenStart.value : position;
  const next = source.value.slice(0, start) + value + source.value.slice(position);
  emit('update:modelValue', next);
  suggestionsOpen.value = false;
  selected.value = 0;
  token.value = '';
  await nextTick();
  const caret = start + value.length - caretBack;
  textarea.value?.focus();
  textarea.value?.setSelectionRange(caret, caret);
}

async function insertField(value: unknown) {
  if (typeof value !== 'string' || !value) return;
  await insertAtCursor(value);
  fieldChoice.value = undefined;
}

async function insertFunction(value: unknown) {
  if (typeof value !== 'string' || !value) return;
  await insertAtCursor(`${value}()`, false, 1);
  functionChoice.value = undefined;
}

function refreshSuggestions() {
  const position = currentCursor();
  const match = source.value.slice(0, position).match(/[A-Za-z_][A-Za-z0-9_.]*$/);
  token.value = match?.[0] ?? '';
  tokenStart.value = position - token.value.length;
  suggestionsOpen.value = Boolean(token.value && suggestions.value.length);
  selected.value = 0;
}

function textInput(event: Event) {
  if (!(event.target instanceof HTMLTextAreaElement)) return;
  emit('update:modelValue', event.target.value);
  nextTick(refreshSuggestions);
}

function refreshAfterNavigation(event: KeyboardEvent) {
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) refreshSuggestions();
}

function chooseSuggestion(suggestion: Suggestion) {
  void insertAtCursor(suggestion.value, true, suggestion.caretBack ?? 0);
}

function keydown(event: KeyboardEvent) {
  if ((event.ctrlKey || event.metaKey) && event.code === 'Space') {
    event.preventDefault();
    refreshSuggestions();
    suggestionsOpen.value = true;
    return;
  }
  if (!suggestionsOpen.value) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    suggestionsOpen.value = false;
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const direction = event.key === 'ArrowDown' ? 1 : suggestions.value.length - 1;
    selected.value = (selected.value + direction) % Math.max(1, suggestions.value.length);
  } else if (event.key === 'Enter' || event.key === 'Tab') {
    const suggestion = suggestions.value[selected.value];
    if (!suggestion) return;
    event.preventDefault();
    chooseSuggestion(suggestion);
  }
}
</script>

<template>
  <div class="space-y-2">
    <label :for="expressionId" class="text-sm font-medium">{{ t('expression') }}</label>

    <div class="grid grid-cols-2 gap-2">
      <ExpressionSourcePicker
        v-model="fieldChoice"
        :items="fieldItems"
        :placeholder="uiText('settingsInsertField')"
        @update:model-value="insertField"
      />
      <ExpressionSourcePicker
        v-model="functionChoice"
        :items="functionItems"
        :placeholder="uiText('settingsInsertFunction')"
        @update:model-value="insertFunction"
      />
    </div>

    <div class="relative">
      <FieldErrorTooltip v-slot="{ invalid, describedBy }" :error="errorMessage">
        <textarea
          ref="textarea"
          :id="expressionId"
          :value="source"
          rows="6"
          maxlength="4096"
          spellcheck="false"
          :aria-invalid="invalid || undefined"
          :aria-describedby="describedBy ?? statusId"
          class="w-full rounded-lg border border-default bg-default px-3 py-2 font-mono text-sm"
          @input="textInput"
          @click="refreshSuggestions"
          @keyup="refreshAfterNavigation"
          @keydown="keydown"
        />

        <div
          v-if="suggestionsOpen"
          class="absolute z-20 mt-1 max-h-48 w-full overflow-y-auto rounded-lg border border-default bg-elevated p-1 shadow-lg"
        >
          <button
            v-for="suggestion in suggestions"
            :key="`${suggestion.kind}:${suggestion.value}`"
            type="button"
            class="flex w-full items-center justify-between gap-3 rounded p-1.5 text-left text-xs hover:bg-accented"
            :class="{ 'bg-accented': suggestion === suggestions[selected] }"
            role="option"
            :aria-selected="suggestion === suggestions[selected]"
            @mouseenter="selected = suggestions.indexOf(suggestion)"
            @mousedown.prevent="chooseSuggestion(suggestion)"
          >
            <span class="font-mono">{{ suggestion.label }}</span>
            <span class="text-muted">{{ uiText(suggestionKindLabels[suggestion.kind]) }}</span>
          </button>
        </div>
      </FieldErrorTooltip>
    </div>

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
