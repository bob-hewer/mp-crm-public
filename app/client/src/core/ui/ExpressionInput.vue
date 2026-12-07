<script setup lang="ts">
import { computed, nextTick, ref, useId } from 'vue';
import UButton from '@nuxt/ui/components/Button.vue';
import UInput from '@nuxt/ui/components/Input.vue';
import UModal from '@nuxt/ui/components/Modal.vue';
import UPopover from '@nuxt/ui/components/Popover.vue';
import UTextarea from '@nuxt/ui/components/Textarea.vue';
import { useUiText } from '@core/i18n/ui-text';
import { templateParts } from '@core/formulas/binding-expression';
import ExpressionSourceList from './ExpressionSourceList.vue';
import ExpressionTextEditor from './ExpressionTextEditor.vue';
import FieldSegments from './FieldSegments.vue';
import ExpressionToggle from './ExpressionToggle.vue';
import type { ExpressionToken } from './expression-token';

type EditorSource = { value: string; label: string; insertion?: string };
const uiText = useUiText();
const props = defineProps<{
  modelValue: string;
  choices: readonly EditorSource[];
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
}>();
const emit = defineEmits<{
  'update:modelValue': [string];
  'edit-tag': [token: ExpressionToken];
  'toggle-expression': [];
}>();
const surface = ref<InstanceType<typeof ExpressionTextEditor>>();
const frame = ref<HTMLElement>();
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
const completionOpen = ref(false);
const opened = computed(() => sourceOpen.value || completionOpen.value);
const search = ref('');
const query = ref('');
const selected = ref(0);
const tokenStart = ref(0);
let caret = { start: props.raw ? props.modelValue.length : 0, end: props.modelValue.length };
const editing = ref<{ token?: ExpressionToken; text: string; literal: boolean }>();

const tokens = computed(() => {
  if (props.customTokens) return props.customTokens;
  const choices = new Map(props.choices.map((choice) => [choice.value, choice.label]));
  for (const choice of props.choices)
    if (choice.insertion) choices.set(choice.insertion, choice.label);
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
        const direct = choices.get(referenceValue(part.expression));
        if (direct)
          return [
            { from: offset, to: from, label: direct, source: part.source, value: part.expression },
          ];
        return lexicalTokens(part.source.slice(2, -2), offset + 2, choices);
      });
    } catch {
      return [];
    }
  };
});
function referenceValue(source: string) {
  return /^ref\(\s*(["'])([^"']+)\1\s*\)$/.exec(source)?.[2] ?? source;
}
function lexicalTokens(
  source: string,
  offset: number,
  labels: ReadonlyMap<string, string>,
): ExpressionToken[] {
  return Array.from(
    source.matchAll(
      /ref\(\s*(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')\s*\)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*/g,
    ),
  ).flatMap((match) => {
    const value = match[0];
    const label = labels.get(referenceValue(value)) ?? (/^["']/.test(value) ? value : undefined);
    const from = match.index + offset;
    return label === undefined
      ? []
      : [{ from, to: from + value.length, label, source: value, value }];
  });
}
function saveCaret() {
  caret = surface.value?.selection() ?? caret;
}
function focus(all = false) {
  surface.value?.focus(all);
  saveCaret();
}
defineExpose({ focus, insertText });
function close(open: boolean) {
  if (open) return;
  sourceOpen.value = false;
  completionOpen.value = false;
}
function openSources() {
  if (document.activeElement === surface.value?.element()) saveCaret();
  else if (!completionOpen.value && !sourceOpen.value && props.allowTemplateText)
    caret = { start: props.modelValue.length, end: props.modelValue.length };
  const closing = sourceOpen.value;
  sourceOpen.value = !closing;
  completionOpen.value = false;
  search.value = '';
  if (closing) void nextTick(() => focus());
}
const content = {
  align: 'start' as const,
  sideOffset: 5,
  onOpenAutoFocus: (event: Event) => {
    if (completionOpen.value) event.preventDefault();
  },
  onCloseAutoFocus: (event: Event) => event.preventDefault(),
  onEscapeKeyDown: () => {
    void nextTick(() => focus());
  },
  onInteractOutside: (event: Event) => {
    if (event.target instanceof Node && frame.value?.contains(event.target)) event.preventDefault();
  },
};
function insideExpression(position: number) {
  const before = props.modelValue.slice(0, position);
  return (props.raw && !props.textTemplate) || before.lastIndexOf('{{') > before.lastIndexOf('}}');
}
function insert(value: string, start: number, end: number, back = 0) {
  close(false);
  surface.value?.replace(start, end, value, start + value.length - back);
  saveCaret();
}
function insertText(value: string, back = 0) {
  insert(value, caret.start, caret.end, back);
}
function insertSource(source: EditorSource) {
  const expression = props.sourceInsertion
    ? props.sourceInsertion(source)
    : (source.insertion ?? source.value);
  if (!expression) return;
  insertText(props.raw || insideExpression(caret.start) ? expression : `{{ ${expression} }}`);
}
function insertFunction(name: string, start = caret.start) {
  const expression = `${name}()`;
  const direct = insideExpression(start);
  insert(direct ? expression : `{{ ${expression} }}`, start, caret.end, direct ? 1 : 4);
}
const suggestions = computed(() =>
  [
    ...props.choices.map((source) => ({ label: source.label, value: source.value, source })),
    ...(props.functions ?? []).map((name) => ({
      label: `${name}(…)`,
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
  query.value = source.slice(0, caret.start).match(/[A-Za-z_][A-Za-z0-9_.]*$/)?.[0] ?? '';
  tokenStart.value = caret.start - query.value.length;
  selected.value = 0;
  completionOpen.value =
    insideExpression(caret.start) && (explicit || !!query.value) && suggestions.value.length > 0;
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
    if (expression) insert(expression, tokenStart.value, caret.end);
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
  saveCaret();
  const value = token.value ?? token.source;
  editing.value = { token, text: value, literal: false };
}
function editText() {
  close(false);
  editing.value = { text: '', literal: true };
}
function saveTag() {
  const current = editing.value;
  if (!current) return;
  if (current.token) {
    const { token } = current;
    const value = token.source.startsWith('{{') ? `{{ ${current.text} }}` : current.text;
    insert(value, token.from, token.to);
  } else insertText(`{{ ${JSON.stringify(current.text)} }}`);
  editing.value = undefined;
}
</script>

<template>
  <component :is="fxLabel ? FieldSegments : 'div'" :aria-label="fxLabel ? label : undefined">
    <div ref="frame" class="workflow-expression h-full min-w-0">
      <UPopover
        :open="opened"
        :content="content"
        :ui="{ content: 'w-96 max-w-[calc(100vw-2rem)]' }"
        @update:open="close"
      >
        <template #anchor>
          <div class="flex h-full min-w-0 items-stretch">
            <div class="relative min-w-0 grow">
              <span
                v-if="showPreview"
                data-expression-preview
                aria-hidden="true"
                class="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-[9px] py-[5px] text-sm leading-5 text-highlighted"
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
            <UButton
              type="button"
              size="xs"
              color="neutral"
              variant="ghost"
              icon="i-tabler-list-search"
              class="min-h-(--workflow-input-height,32px) w-8 shrink-0 justify-center self-stretch rounded-none p-0"
              :disabled="disabled"
              :aria-label="uiText('automationsValue1InsertField', label)"
              :aria-expanded="sourceOpen"
              :title="uiText('automationsInsertFieldCtrlSpace')"
              @mousedown.prevent
              @click="openSources"
            />
          </div>
        </template>
        <template #content>
          <section
            v-if="sourceOpen"
            class="grid gap-2 p-2"
            :aria-label="uiText('automationsAvailableFields')"
          >
            <UInput
              v-model="search"
              :aria-label="uiText('automationsSearchFieldsOrResults')"
              :placeholder="uiText('automationsFindAFieldOrStep')"
              icon="i-tabler-search"
              class="w-full"
            />
            <slot
              name="context"
              :search="search"
              :insert="insertText"
              :close="() => close(false)"
            />
            <UButton
              v-if="tagged && allowTemplateText && !customTokens && !raw"
              color="neutral"
              variant="ghost"
              icon="i-tabler-typography"
              @click="editText"
            >
              {{ uiText('expressionTag_text') }}
            </UButton>
            <ExpressionSourceList :items="choices" :search="search" @select="insertSource" />
            <details
              v-if="functions?.length && (!textTemplate || insideExpression(caret.start))"
              class="text-sm"
            >
              <summary class="cursor-pointer rounded p-2 hover:bg-elevated">
                {{ uiText('expressionFunctions') }}
              </summary>
              <UButton
                v-for="name in functions"
                :key="name"
                color="neutral"
                variant="ghost"
                size="xs"
                @click="insertFunction(name)"
                >{{ name }}(…)</UButton
              >
            </details>
            <p class="border-t border-default pt-2 text-xs text-muted">
              {{ uiText('automationsPressCtrlSpaceForExpressionSuggestions') }}
            </p>
          </section>
          <div
            v-else-if="completionOpen"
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
      <UModal
        v-if="tagged && !customTokens"
        :open="Boolean(editing)"
        :title="uiText('expressionEditTag')"
        @update:open="
          (value) => {
            if (!value) editing = undefined;
          }
        "
      >
        <template #body>
          <UTextarea
            v-if="editing"
            v-model="editing.text"
            :aria-label="uiText(editing.literal ? 'expressionTag_text' : 'expression')"
            class="w-full"
          />
        </template>
        <template #footer>
          <UButton color="neutral" variant="outline" @click="editing = undefined">{{
            uiText('cancel')
          }}</UButton>
          <UButton @click="saveTag">{{ uiText('save') }}</UButton>
        </template>
      </UModal>
    </div>
    <template v-if="fxLabel" #actions-start>
      <ExpressionToggle
        active
        :disabled="fixedFx || disabled"
        :label="fxLabel"
        @click="emit('toggle-expression')"
      />
    </template>
  </component>
</template>

<style scoped>
.expression-preview-shown :deep(.cm-content) {
  color: transparent;
}
</style>
