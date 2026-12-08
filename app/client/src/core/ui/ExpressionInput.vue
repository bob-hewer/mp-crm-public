<script setup lang="ts">
import { computed, nextTick, ref } from 'vue';
import type { FieldSize, FieldVariant } from '@core/fields/field-theme';
import { useUiText } from '@core/i18n/ui-text';
import { decodeFormulaString, templateParts } from '@core/formulas/binding-expression';
import type { ExpressionTag } from '@core/formulas/expression-template';
import ExpressionInsertMenu from './ExpressionInsertMenu.vue';
import ExpressionTagSettings from './ExpressionTagSettings.vue';
import ExpressionTextEditor, { type ExpressionCompletion } from './ExpressionTextEditor.vue';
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

type EditorSource = { value: string; label: string; insertion?: string; tokenLabel?: string };
type Tag = Omit<ExpressionTag, 'id'>;
const uiText = useUiText();
const props = withDefaults(
  defineProps<{
    modelValue: string;
    choices: readonly EditorSource[];
    menuItems?: ExpressionMenuItem[];
    functions?: readonly string[];
    keywords?: readonly string[];
    size?: FieldSize;
    variant?: FieldVariant;
    describedBy?: string;
    accessibleLabel?: string;
    raw?: boolean;
    tagged?: boolean;
    allowTemplateText?: boolean;
    customTokens?: (source: string) => readonly ExpressionToken[];
    sourceInsertion?: (choice: EditorSource) => string;
    textTemplate?: boolean;
    fxLabel?: string;
    fixedFx?: boolean;
    /** A single-reference operand replaces its source until the user enables formula editing. */
    pickReference?: (value: string) => void;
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
let lastFocused = false;
function onFocus(value: boolean) {
  focused.value = value;
  if (value) lastFocused = true;
  else saveCaret();
}
const showPreview = computed(
  () =>
    !props.tagged &&
    !focused.value &&
    props.preview !== undefined &&
    props.preview !== props.modelValue,
);
const sourceOpen = ref(false);
let closingFromTrigger = false;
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
  const choice =
    choices.get(quotedPath ? decodeFormulaString(quotedPath) : value) ?? choices.get(value);
  if (choice)
    return {
      label: choice.tokenLabel ?? expressionFieldLabel(choice.label),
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
  if (all) caret.value = { start: 0, end: props.modelValue.length };
  surface.value?.focus(all);
  if (!all) saveCaret();
}
defineExpose({ focus, insertText });
function close() {
  sourceOpen.value = false;
}
function setSourceOpen(open: boolean) {
  if (open) {
    if (document.activeElement === surface.value?.element()) saveCaret();
    else if (!focused.value && props.allowTemplateText && !lastFocused)
      caret.value = { start: props.modelValue.length, end: props.modelValue.length };
  }
  sourceOpen.value = open;
  if (!open && closingFromTrigger) restoreEditorFocus();
  closingFromTrigger = false;
}
function restoreEditorFocus() {
  const { start, end } = caret.value;
  void nextTick(() => surface.value?.focusRange(start, end));
}
function insideExpression(position: number, source = props.modelValue) {
  const before = source.slice(0, position);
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
  if (props.pickReference) {
    close();
    props.pickReference(source.value);
    return;
  }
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
const suggestions = computed<ExpressionCompletion[]>(() => [
  ...props.choices.map((source) => ({
    label: source.label,
    description: source.value,
    value: () =>
      props.sourceInsertion ? props.sourceInsertion(source) : (source.insertion ?? source.value),
  })),
  ...(props.functions ?? []).map((name) => ({
    label: functionLabel(name),
    description: name,
    value: `${name}()`,
    caretBack: 1,
  })),
  ...(props.keywords ?? []).map((word) => ({ label: word, description: word, value: word })),
]);
function completionContext(source: string, position: number, explicit: boolean) {
  if (!insideExpression(position, source)) return null;
  const query = source.slice(0, position).match(/[A-Za-z_][A-Za-z0-9_.]*$/)?.[0] ?? '';
  return query || explicit ? { from: position - query.length, query } : null;
}
function editorInput(source: string) {
  sourceOpen.value = false;
  emit('update:modelValue', source);
}
function edit(token: ExpressionToken) {
  if (props.customTokens) {
    close();
    emit('edit-tag', token);
    return;
  }
  if (token.tag) {
    close();
    saveCaret();
    editing.value = { token, tag: token.tag };
  }
}
function closeTag() {
  editing.value = undefined;
  restoreEditorFocus();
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
  if (props.pickReference && tag.kind === 'field' && tag.path) {
    props.pickReference(tag.path);
    restoreEditorFocus();
    return;
  }
  const { start, end, value } = change;
  if (props.modelValue.slice(start, end) === value) restoreEditorFocus();
  else insert(value, start, end);
}
</script>

<template>
  <FieldSegments
    ref="frame"
    :aria-label="label"
    class="expression-input"
    :size="size"
    :invalid="Boolean(error)"
  >
    <ExpressionTextEditor
      ref="surface"
      :value="modelValue"
      :tokens="tokens"
      :size="size"
      :variant="
        variant === 'ghost' && (focused || sourceOpen || editing || error) ? 'outline' : variant
      "
      :placeholder="placeholder"
      :described-by="describedBy"
      :error="error"
      :disabled="disabled"
      :label="accessibleLabel ?? uiText('automationsValue1ExpressionText', label)"
      :max-length="maxLength"
      :show-preview="showPreview"
      :preview="preview"
      :choices="suggestions"
      :context-at="completionContext"
      :completing="!sourceOpen && !editing"
      @focus="onFocus"
      @input="editorInput"
      @tag="edit"
    />
    <template v-if="!disabled" #actions>
      <ExpressionInsertMenu
        editor
        :open="sourceOpen"
        :items="menu"
        :reference="frame?.element"
        :size="size"
        @update:open="setSourceOpen"
        @escape-key-down="restoreEditorFocus"
      >
        <FieldSegmentButton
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
        :disabled="disabled"
        :label="fxLabel"
        @click="fixedFx ? focus() : emit('toggle-expression')"
      />
    </template>
  </FieldSegments>
  <ExpressionTagSettings
    v-if="editing"
    :tag="editing.tag"
    :kinds="tagKinds"
    :sources="choices"
    :size="size"
    :valid="validTag"
    @close="closeTag"
    @save="saveTag"
  >
    <template #formula="{ value, update }">
      <ExpressionInput
        raw
        tagged
        :size="size"
        :model-value="value"
        :choices="choices"
        :functions="functions"
        :label="uiText('expressionTag_formula')"
        @update:model-value="update"
      />
    </template>
  </ExpressionTagSettings>
</template>
