<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import { useUiText } from '@core/i18n/ui-text';
import { decodeFormulaString, templateParts } from '@core/formulas/binding-expression';
import type { ExpressionTag } from '@core/formulas/expression-template';
import ExpressionInsertMenu from './ExpressionInsertMenu.vue';
import ExpressionTagSettings from './ExpressionTagSettings.vue';
import ExpressionTextEditor from './ExpressionTextEditor.vue';
import FieldSegmentButton from './FieldSegmentButton.vue';
import FieldSegments from './FieldSegments.vue';
import ExpressionToggle from './ExpressionToggle.vue';
import { expressionFieldLabel, type ExpressionToken } from './expression-token';
import {
  functionLabel,
  functionMenuItems,
  sourceMenuItems,
  type ExpressionMenuItem,
} from './expression-menu';

type EditorSource = { value: string; label: string; insertion?: string };
type Tag = Omit<ExpressionTag, 'id'>;
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    modelValue: string;
    choices: readonly EditorSource[];
    menuItems?: ExpressionMenuItem[];
    functions?: readonly string[];
    raw?: boolean;
    tagged?: boolean;
    allowTemplateText?: boolean;
    customTokens?: (source: string) => readonly ExpressionToken[];
    sourceInsertion?: (choice: EditorSource) => string;
    textTemplate?: boolean;
    fxLabel?: string;
    fixedFx?: boolean;
    preview?: string;
    maxLength?: number;
    disabled?: boolean;
    label: string;
    placeholder?: string;
    error?: string;
  }>(),
  { maxLength: 16000 },
);
const emit = defineEmits<{
  'update:modelValue': [string];
  'edit-tag': [token: ExpressionToken];
  'toggle-expression': [];
}>();
const surface = ref<InstanceType<typeof ExpressionTextEditor>>();
const frame = ref<InstanceType<typeof FieldSegments>>();
const focused = ref(false);
const showPreview = computed(
  () =>
    !props.tagged &&
    !focused.value &&
    props.preview !== undefined &&
    props.preview !== props.modelValue,
);
const id = useId();
const sourceOpen = ref(false);
let closingFromTrigger = false;
const completionOpen = ref(false);
const query = ref('');
const selected = ref(0);
const tokenStart = ref(0);
const caret = ref({ start: props.raw ? props.modelValue.length : 0, end: props.modelValue.length });
const editing = ref<{ token?: ExpressionToken; tag: Tag }>();
const tagKinds = computed<Tag['kind'][]>(() => [
  ...(props.allowTemplateText || editing.value?.tag.kind === 'text' ? (['text'] as const) : []),
  ...(props.choices.length ? (['field'] as const) : []),
  'formula',
]);
const quotedStringPattern = /^(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')$/;
const referencePattern = /^ref\(\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)$/;

const tokens = computed(() => {
  if (props.customTokens) return props.customTokens;
  const choices = new Map(props.choices.map((choice) => [choice.value, choice]));
  for (const choice of props.choices) if (choice.insertion) choices.set(choice.insertion, choice);
  return (source: string): ExpressionToken[] => {
    if (!props.tagged) return [];
    if (props.raw) return lexicalTokens(source, 0, choices);
    try {
      let from = 0;
      return templateParts(source).flatMap((part) => {
        if ('text' in part) {
          from += part.text.length;
          return [];
        }
        const offset = from;
        from += part.source.length;
        const direct = tokenContent(part.expression, choices);
        if (direct) return [{ ...direct, from: offset, to: from, source: part.source }];
        return lexicalTokens(part.source.slice(2, -2), offset + 2, choices);
      });
    } catch {
      return [];
    }
  };
});
function tokenContent(
  value: string,
  choices: ReadonlyMap<string, EditorSource>,
): Pick<ExpressionToken, 'label' | 'title' | 'tag' | 'value'> | undefined {
  const quotedPath = referencePattern.exec(value)?.[1];
  const choice = choices.get(quotedPath ? decodeFormulaString(quotedPath) : value);
  if (choice)
    return {
      label: expressionFieldLabel(choice.label),
      title: choice.label,
      tag: { kind: 'field', path: choice.value },
      value,
    };
  if (quotedStringPattern.test(value)) {
    const text = decodeFormulaString(value);
    return { label: JSON.stringify(text), tag: { kind: 'text', text }, value };
  }
}
function lexicalTokens(
  source: string,
  offset: number,
  choices: ReadonlyMap<string, EditorSource>,
): ExpressionToken[] {
  return Array.from(
    source.matchAll(
      /ref\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*/g,
    ),
  ).flatMap((match) => {
    const value = match[0];
    const content = tokenContent(value, choices);
    const from = match.index + offset;
    return content ? [{ ...content, from, to: from + value.length, source: value }] : [];
  });
}
function saveCaret() {
  caret.value = surface.value?.selection() ?? caret.value;
}
function focus(all = false) {
  surface.value?.focus(all);
  saveCaret();
}
defineExpose({ focus, insertText });
function close() {
  sourceOpen.value = false;
  completionOpen.value = false;
}
function setSourceOpen(open: boolean) {
  if (open) {
    if (document.activeElement === surface.value?.element()) saveCaret();
    else if (!completionOpen.value && props.allowTemplateText)
      caret.value = { start: props.modelValue.length, end: props.modelValue.length };
    completionOpen.value = false;
  }
  sourceOpen.value = open;
  if (!open && closingFromTrigger) restoreEditorFocus();
  closingFromTrigger = false;
}
function restoreEditorFocus() {
  void nextTick(() => focus());
}
const content = {
  align: 'start' as const,
  sideOffset: 5,
  onOpenAutoFocus: (event: Event) => event.preventDefault(),
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
  onEscapeKeyDown: restoreEditorFocus,
  onInteractOutside: (event: Event) => {
    if (event.target instanceof Node && frame.value?.element?.contains(event.target))
      event.preventDefault();
  },
};
function insideExpression(position: number) {
  const before = props.modelValue.slice(0, position);
  return (props.raw && !props.textTemplate) || before.lastIndexOf('{{') > before.lastIndexOf('}}');
}
function insert(value: string, start: number, end: number, back = 0) {
  close();
  surface.value?.replace(start, end, value, start + value.length - back);
  saveCaret();
}
function insertText(value: string, back = 0) {
  insert(value, caret.value.start, caret.value.end, back);
}
function insertSource(source: EditorSource) {
  const expression = props.sourceInsertion
    ? props.sourceInsertion(source)
    : (source.insertion ?? source.value);
  if (!expression) return;
  insertText(props.raw || insideExpression(caret.value.start) ? expression : `{{ ${expression} }}`);
}
function insertFunction(name: string, start = caret.value.start) {
  const expression = `${name}()`;
  const direct = insideExpression(start);
  insert(direct ? expression : `{{ ${expression} }}`, start, caret.value.end, direct ? 1 : 4);
}
const menu = computed<ExpressionMenuItem[]>(() => [
  ...(props.menuItems ?? []),
  ...(props.tagged && props.allowTemplateText && !props.customTokens
    ? [{ label: uiText('expressionTag_text'), icon: 'i-tabler-typography', onSelect: editText }]
    : []),
  ...sourceMenuItems(props.choices, insertSource),
  ...(props.functions?.length && (!props.textTemplate || insideExpression(caret.value.start))
    ? [
        {
          label: uiText('expressionFunctions'),
          children: functionMenuItems(props.functions, uiText, insertFunction),
        },
      ]
    : []),
]);
const suggestions = computed(() =>
  [
    ...props.choices.map((source) => ({ label: source.label, value: source.value, source })),
    ...(props.functions ?? []).map((name) => ({
      label: functionLabel(name),
      value: name,
      source: undefined,
    })),
  ]
    .filter((item) =>
      `${item.label} ${item.value}`.toLocaleLowerCase().includes(query.value.toLocaleLowerCase()),
    )
    .slice(0, 30),
);
function refreshCompletion(source: string, explicit = false) {
  saveCaret();
  query.value = source.slice(0, caret.value.start).match(/[A-Za-z_][A-Za-z0-9_.]*$/)?.[0] ?? '';
  tokenStart.value = caret.value.start - query.value.length;
  selected.value = 0;
  completionOpen.value =
    insideExpression(caret.value.start) &&
    (explicit || !!query.value) &&
    suggestions.value.length > 0;
}
function editorInput(source: string) {
  sourceOpen.value = false;
  emit('update:modelValue', source);
  void nextTick(() => refreshCompletion(source));
}
function choose(index: number) {
  const suggestion = suggestions.value[index];
  if (!suggestion) return;
  if (!suggestion.source) insertFunction(suggestion.value, tokenStart.value);
  else {
    const item = suggestion.source;
    const expression = props.sourceInsertion
      ? props.sourceInsertion(item)
      : (item.insertion ?? item.value);
    if (expression) insert(expression, tokenStart.value, caret.value.end);
  }
}
function keydown(event: KeyboardEvent) {
  sourceOpen.value = false;
  if ((event.ctrlKey || event.metaKey) && event.code === 'Space') {
    event.preventDefault();
    refreshCompletion(props.modelValue, true);
  } else if (completionOpen.value && event.key === 'Escape') {
    event.preventDefault();
    completionOpen.value = false;
  } else if (completionOpen.value && ['ArrowDown', 'ArrowUp'].includes(event.key)) {
    event.preventDefault();
    const size = suggestions.value.length;
    if (size) selected.value = (selected.value + (event.key === 'ArrowDown' ? 1 : size - 1)) % size;
  } else if (completionOpen.value && ['Enter', 'Tab'].includes(event.key)) {
    event.preventDefault();
    choose(selected.value);
  }
}
function edit(token: ExpressionToken) {
  if (props.customTokens) {
    emit('edit-tag', token);
    return;
  }
  if (token.tag) {
    close();
    saveCaret();
    editing.value = { token, tag: token.tag };
  }
}
function editText() {
  close();
  editing.value = { tag: { kind: 'text', text: '' } };
}
function tagExpression(tag: Tag) {
  if (tag.kind === 'text')
    return tag.text?.includes('\0') ? undefined : JSON.stringify(tag.text ?? '');
  if (tag.kind === 'field') {
    const field = props.choices.find(({ value }) => tag.path === value);
    return field?.insertion ?? field?.value;
  }
  if (tag.kind === 'formula' && tag.expression?.trim()) return tag.expression;
}
function tagChange(tag: Tag) {
  const current = editing.value;
  const expression = tagExpression(tag);
  if (!current || expression === undefined) return;
  const token = current.token;
  const start = token?.from ?? caret.value.start;
  const end = token?.to ?? caret.value.end;
  if (token && props.modelValue.slice(start, end) !== token.source) return;
  if (
    token &&
    ((tag.kind === 'field' && current.tag.kind === 'field' && tag.path === current.tag.path) ||
      (tag.kind === 'text' && current.tag.kind === 'text' && (tag.text ?? '') === current.tag.text))
  )
    return { start, end, value: token.source };

  const standalone = token ? !props.raw && token.source.startsWith('{{') : !insideExpression(start);
  let value = expression;
  if (standalone) value = `{{ ${expression} }}`;
  // Replacing an operand with a calculation must preserve its precedence within the outer formula.
  else if (tag.kind === 'formula' && (start !== 0 || end !== props.modelValue.length))
    value = `(${expression})`;
  const limit = Math.max(props.modelValue.length, props.maxLength);
  if (props.modelValue.length - (end - start) + value.length > limit) return;
  return { start, end, value };
}
function validTag(tag: Tag) {
  return Boolean(tagChange(tag));
}
function saveTag(tag: Tag) {
  const change = tagChange(tag);
  if (!change) return;
  editing.value = undefined;
  const { start, end, value } = change;
  if (props.modelValue.slice(start, end) === value) restoreEditorFocus();
  else insert(value, start, end);
}
</script>

<template>
  <FieldSegments
    ref="frame"
    :aria-label="label"
    class="expression-input font-sans text-base/5 font-normal md:text-sm/5"
    input
    :invalid="Boolean(error)"
  >
    <div class="workflow-expression h-full min-w-0">
      <UPopover
        v-model:open="completionOpen"
        :content="content"
        :ui="{ content: 'w-96 max-w-[calc(100vw-2rem)]' }"
      >
        <template #anchor>
          <div class="flex h-full min-w-0 items-stretch">
            <div class="relative min-w-0 grow">
              <span
                v-if="showPreview"
                data-expression-preview
                aria-hidden="true"
                class="expression-input__preview pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words text-highlighted"
                >{{ preview }}</span
              >
              <ExpressionTextEditor
                :class="{ 'expression-preview-shown': showPreview }"
                :completion-id="completionOpen ? `${id}-suggestions` : undefined"
                :active-option="completionOpen ? `${id}-suggestion-${selected}` : undefined"
                :max-length="maxLength"
                ref="surface"
                :value="modelValue"
                :tokens="tokens"
                :placeholder="placeholder"
                :error="error"
                :disabled="disabled"
                :label="uiText('automationsValue1ExpressionText', label)"
                @focus="focused = $event"
                @input="editorInput"
                @keydown="keydown"
                @tag="edit"
              />
            </div>
          </div>
        </template>
        <template #content>
          <div
            v-if="completionOpen"
            :id="`${id}-suggestions`"
            role="listbox"
            :aria-label="uiText('automationsExpressionSuggestions')"
            class="max-h-56 overflow-auto p-1"
          >
            <button
              v-for="(item, index) in suggestions"
              :key="item.value"
              :id="`${id}-suggestion-${index}`"
              type="button"
              role="option"
              :aria-selected="index === selected"
              class="flex w-full flex-col rounded px-2 py-1.5 text-left"
              :class="index === selected ? 'bg-elevated' : ''"
              @mousedown.prevent
              @click="choose(index)"
            >
              <span class="text-sm">{{ item.label }}</span
              ><code class="break-all text-xs text-muted">{{ item.value }}</code>
            </button>
          </div>
        </template>
      </UPopover>
      <ExpressionTagSettings
        v-if="editing"
        :tag="editing.tag"
        :kinds="tagKinds"
        :sources="choices"
        :valid="validTag"
        @close="editing = undefined"
        @save="saveTag"
      >
        <template #formula="{ value, update }">
          <ExpressionInput
            raw
            :model-value="value"
            :choices="choices"
            :functions="functions"
            :label="uiText('expressionTag_formula')"
            @update:model-value="update"
          />
        </template>
      </ExpressionTagSettings>
    </div>
    <template #actions>
      <ExpressionInsertMenu
        editor
        :open="sourceOpen"
        :items="menu"
        :disabled="disabled"
        @update:open="setSourceOpen"
        @escape-key-down="restoreEditorFocus"
      >
        <FieldSegmentButton
          :disabled="disabled"
          :label="uiText('automationsValue1InsertField', label)"
          :title="uiText('automationsInsertFieldCtrlSpace')"
          @mousedown.prevent
          @click.capture="closingFromTrigger = sourceOpen"
        />
      </ExpressionInsertMenu>
    </template>
    <template v-if="fxLabel" #fx>
      <ExpressionToggle
        active
        :disabled="fixedFx || disabled"
        :label="fxLabel"
        @click="emit('toggle-expression')"
      />
    </template>
  </FieldSegments>
</template>

<style scoped>
.expression-input {
  --expression-content-height: var(--field-segments-content-height);
  --expression-content-padding: calc(var(--spacing) * 1.5) calc(var(--spacing) * 2.5);
}
.expression-input__preview {
  padding: var(--expression-content-padding);
}
.expression-preview-shown :deep(.cm-content) {
  color: transparent;
}
</style>
