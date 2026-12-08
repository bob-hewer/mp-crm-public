<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { Extension, Node, type Editor, type JSONContent } from '@tiptap/core';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import { closeHistory } from '@tiptap/pm/history';
import { VueNodeViewRenderer, type Editor as VueEditor } from '@tiptap/vue-3';
import { exitSuggestion } from '@tiptap/suggestion';
import UBadge from '@nuxt/ui/components/Badge.vue';
import UEditor from '@nuxt/ui/components/Editor.vue';
import UEditorSuggestionMenu, {
  type EditorSuggestionMenuProps,
} from '@nuxt/ui/components/EditorSuggestionMenu.vue';
import { useFieldGroup } from '@nuxt/ui/composables/useFieldGroup';
import { useFormField } from '@nuxt/ui/composables/useFormField';
import { tv } from '@nuxt/ui/utils/tv';
import inputTagsTheme from '#build/ui/input-tags';
import { fieldFocusClasses, type FieldSize, type FieldVariant } from '@core/fields/field-theme';
import {
  breakType,
  documentPosition,
  expressionClipboard,
  expressionDocument,
  expressionSource,
  sourceOffset,
  tokenType,
  updateExpressionDocument,
} from './expression-document';
import type { ExpressionToken } from './expression-token';
import ExpressionTokenBadge from './ExpressionTokenBadge.vue';

export interface ExpressionCompletion {
  label: string;
  description: string;
  value: string | (() => string);
  caretBack?: number;
}

const props = defineProps<{
  value: string;
  tokens: (source: string) => readonly ExpressionToken[];
  label: string;
  placeholder?: string;
  describedBy?: string;
  error?: string;
  disabled?: boolean;
  size?: FieldSize;
  variant?: FieldVariant;
  showPreview?: boolean;
  preview?: string;
  maxLength: number;
  completing?: boolean;
  choices: ExpressionCompletion[];
  contextAt: (
    source: string,
    position: number,
    explicit: boolean,
  ) => { from: number; query: string } | null;
}>();
const emit = defineEmits<{
  input: [value: string];
  focus: [focused: boolean];
  tag: [token: ExpressionToken];
}>();
const control = ref<{ editor?: VueEditor }>();
const editor = computed(() => control.value?.editor);
const { size: groupSize, orientation } = useFieldGroup<{ size?: FieldSize }>(props);
const {
  id,
  ariaAttrs,
  size: formSize,
  disabled: formDisabled,
  emitFormInput,
  emitFormChange,
  emitFormFocus,
  emitFormBlur,
} = useFormField<{ size?: FieldSize }>(props);
const resolvedSize = computed(() => ((groupSize.value ?? formSize.value) === 'sm' ? 'sm' : 'md'));
const badgeSize = () => (resolvedSize.value === 'sm' ? 'xs' : 'sm');
const initialDocument = expressionDocument(props.value, props.tokens);
const readonlyContent = computed(
  () => expressionDocument(props.value, props.tokens).content?.[0]?.content,
);
const theme = tv(inputTagsTheme);
const appearance = computed(() =>
  theme({
    size: resolvedSize.value,
    variant: formDisabled.value ? 'none' : (props.variant ?? 'outline'),
    color: props.error ? 'error' : 'primary',
    fieldGroup: orientation.value,
    highlight: Boolean(props.error),
  }),
);
const rootClass = computed(() =>
  appearance.value.root({
    class: appearance.value.base({
      class: [
        'relative grow min-w-0 items-stretch',
        fieldFocusClasses.composite,
        formDisabled.value && 'cursor-default',
      ],
    }),
  }),
);

const suggestionId = 'expressionSuggestion';
const suggestionKey = new PluginKey(suggestionId);
const items = computed(() =>
  props.choices.map((item) => ({ ...item, kind: 'expression' as const })),
);
let explicitPosition: number | undefined;
const suggestion: EditorSuggestionMenuProps['suggestion'] = {
  findSuggestionMatch: ({ $position }) => {
    const doc = $position.doc;
    const source = expressionSource(doc);
    const position = sourceOffset(doc, $position.pos);
    const explicit = explicitPosition === $position.pos;
    const match = props.completing === false ? null : props.contextAt(source, position, explicit);
    if (!match) return null;
    const from = documentPosition(doc, match.from, -1);
    if (!explicit && $position.pos - from === 1 && doc.nodeAt(from)?.type.name === tokenType)
      return null;
    return { range: { from, to: $position.pos }, query: match.query, text: match.query };
  },
};

function changeDocument(target: Editor, source: string, anchor: number, head = anchor) {
  return updateExpressionDocument(target.state.tr, source, props.tokens, anchor, head);
}
function replacement(target: Editor, from: number, to: number, value: string, anchor: number) {
  const source = expressionSource(target.state.doc);
  return changeDocument(target, source.slice(0, from) + value + source.slice(to), anchor);
}
const handlers = {
  expression: {
    canExecute: () => true,
    isActive: () => false,
    execute: (target: Editor, item: ExpressionCompletion) =>
      target.chain().command(({ tr }) => {
        const value = typeof item.value === 'function' ? item.value() : item.value;
        const pos = sourceOffset(tr.doc, tr.selection.from);
        const source = expressionSource(tr.doc);
        updateExpressionDocument(
          tr,
          source.slice(0, pos) + value + source.slice(pos),
          props.tokens,
          pos + value.length - (item.caretBack ?? 0),
        );
        explicitPosition = undefined;
        return true;
      }),
  },
};

function menuRoot(target: Editor) {
  return target.view.dom.closest<HTMLElement>('[role=dialog]') ?? document.body;
}
function editTag(position: number) {
  const doc = editor.value?.state.doc;
  if (!doc) return;
  const from = sourceOffset(doc, position);
  const token = props.tokens(expressionSource(doc)).find((candidate) => candidate.from === from);
  if (token) emit('tag', token);
}
const token = Node.create({
  name: tokenType,
  inline: true,
  group: 'inline',
  atom: true,
  draggable: true,
  addOptions: () => ({ badgeSize, onEdit: editTag }),
  addAttributes: () => ({
    source: { default: '' },
    label: { default: '' },
    title: { default: null },
  }),
  parseHTML: () => [{ tag: 'span[data-expression-token]' }],
  renderHTML: ({ node }) => [
    'span',
    {
      'data-expression-token': '',
      source: node.attrs['source'],
      label: node.attrs['label'],
      title: node.attrs['title'],
    },
    node.attrs['label'],
  ],
  renderText: ({ node }) => String(node.attrs['source']),
  addNodeView: () => VueNodeViewRenderer(ExpressionTokenBadge),
});
const lineBreak = Node.create({
  name: breakType,
  inline: true,
  group: 'inline',
  selectable: false,
  addAttributes: () => ({ source: { default: '\n' } }),
  parseHTML: () => [{ tag: 'br' }],
  renderHTML: ({ node }) => ['br', { source: node.attrs['source'] }],
  renderText: ({ node }) => String(node.attrs['source']),
});
function normalize(target: Editor) {
  const { doc, selection } = target.state;
  const transaction = changeDocument(
    target,
    expressionSource(doc),
    sourceOffset(doc, selection.anchor),
    sourceOffset(doc, selection.head),
  );
  if (transaction.docChanged) target.view.dispatch(transaction.setMeta('addToHistory', false));
}

const external = new PluginKey('externalExpressionSource');
const expressionEditing = Extension.create({
  name: 'expressionEditing',
  addKeyboardShortcuts() {
    const target = this.editor;
    function newline() {
      const { doc, selection } = target.state;
      const from = sourceOffset(doc, selection.from);
      const to = sourceOffset(doc, selection.to);
      target.view.dispatch(closeHistory(replacement(target, from, to, '\n', from + 1)));
      return true;
    }
    return { Enter: newline, 'Shift-Enter': newline };
  },
  addProseMirrorPlugins() {
    const target = this.editor;
    return [
      new Plugin({
        filterTransaction(transaction, state) {
          return (
            !transaction.docChanged ||
            transaction.getMeta(external) ||
            expressionSource(transaction.doc).length <=
              Math.max(expressionSource(state.doc).length, props.maxLength)
          );
        },
        appendTransaction(transactions, _, state) {
          if (!transactions.some((transaction) => transaction.docChanged) || target.view.composing)
            return;
          const { doc, selection } = state;
          const transaction = updateExpressionDocument(
            state.tr,
            expressionSource(doc),
            props.tokens,
            sourceOffset(doc, selection.anchor),
            sourceOffset(doc, selection.head),
          );
          return transaction.docChanged ? transaction : null;
        },
      }),
    ];
  },
});
const extensions = [token, lineBreak, expressionEditing];
const editorProps = computed<Editor['options']['editorProps']>(() => ({
  attributes: {
    ...(id.value ? { id: id.value } : {}),
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-autocomplete': 'list',
    'aria-label': props.label,
    'aria-invalid': String(Boolean(props.error)),
    ...((props.describedBy ?? ariaAttrs.value?.['aria-describedby'])
      ? { 'aria-describedby': String(props.describedBy ?? ariaAttrs.value?.['aria-describedby']) }
      : {}),
    spellcheck: 'false',
    class: [
      'expression-document w-full min-w-0 whitespace-pre-wrap wrap-anywhere outline-none caret-current',
      'selection:bg-primary/20 [&_p.is-empty:first-child]:before:content-[attr(data-placeholder)]',
      '[&_p.is-empty:first-child]:before:pointer-events-none [&_p.is-empty:first-child]:before:float-start',
      '[&_p.is-empty:first-child]:before:h-0 [&_p.is-empty:first-child]:before:text-dimmed',
      props.showPreview && 'opacity-0',
    ]
      .filter(Boolean)
      .join(' '),
  },
  clipboardTextSerializer: (slice) => expressionSource(slice.content),
  handlePaste(view, event) {
    if (!event.clipboardData?.types.includes('text/plain')) return false;
    const source = event.clipboardData.getData('text/plain');
    const slice = expressionClipboard(source, view.state.doc, props.tokens);
    view.dispatch(
      view.state.tr.replaceSelection(slice).setMeta('paste', true).setMeta('uiEvent', 'paste'),
    );
    return true;
  },
  handleDOMEvents: {
    keydown(view, event) {
      if (!(event.ctrlKey || event.metaKey) || event.code !== 'Space') {
        explicitPosition = undefined;
        return false;
      }
      event.preventDefault();
      explicitPosition = view.state.selection.from;
      view.dispatch(view.state.tr);
      return true;
    },
    compositionend() {
      requestAnimationFrame(() => {
        if (editor.value && !editor.value.isDestroyed) normalize(editor.value);
      });
      return false;
    },
  },
}));
watch(editorProps, (value) => editor.value?.setOptions({ editorProps: value }));
watch(
  () => props.completing,
  (value) => {
    if (value === false && editor.value) {
      explicitPosition = undefined;
      exitSuggestion(editor.value.view, suggestionKey);
    }
  },
);
watch([() => props.value, () => props.tokens], ([value]) => {
  const target = editor.value;
  if (!target) return;
  const { doc, selection } = target.state;
  const anchor = Math.min(value.length, sourceOffset(doc, selection.anchor));
  const head = Math.min(value.length, sourceOffset(doc, selection.head));
  const transaction = changeDocument(target, value, anchor, head);
  if (transaction.docChanged)
    target.view.dispatch(transaction.setMeta(external, true).setMeta('addToHistory', false));
});

function update(_: JSONContent) {
  if (!editor.value) return;
  const value = expressionSource(editor.value.state.doc);
  if (value !== props.value) {
    emitFormInput();
    emitFormChange();
    emit('input', value);
  }
}
let pendingFocus: boolean | undefined;
function focus(all = false) {
  if (formDisabled.value) return;
  if (!editor.value || !editor.value.view.dom.isConnected) {
    pendingFocus = all;
    return;
  }
  editor.value.view.focus();
  if (all) {
    const { doc } = editor.value.state;
    editor.value.commands.setTextSelection({ from: 1, to: doc.content.size - 1 });
  }
}
function afterMount() {
  requestAnimationFrame(applyPendingFocus);
}
function applyPendingFocus() {
  if (editor.value && pendingFocus !== undefined) {
    const all = pendingFocus;
    pendingFocus = undefined;
    focus(all);
  }
}
watch(editor, applyPendingFocus, { flush: 'post' });
function selection() {
  if (pendingFocus) return { start: 0, end: props.value.length };
  if (!editor.value) return;
  const { doc, selection } = editor.value.state;
  return { start: sourceOffset(doc, selection.from), end: sourceOffset(doc, selection.to) };
}
function focusRange(from: number, to: number) {
  if (!editor.value || formDisabled.value) return;
  const target = editor.value;
  target.view.focus();
  target.commands.setTextSelection({
    from: documentPosition(target.state.doc, from, -1),
    to: documentPosition(target.state.doc, to),
  });
}
function replace(from: number, to: number, value: string, anchor: number) {
  if (!editor.value || formDisabled.value) return;
  explicitPosition = undefined;
  exitSuggestion(editor.value.view, suggestionKey);
  editor.value.view.dispatch(replacement(editor.value, from, to, value, anchor));
  focus();
}
function onFocus(value: boolean) {
  if (value) emitFormFocus();
  else emitFormBlur();
  emit('focus', value);
}
defineExpose({ focus, focusRange, selection, replace, element: () => editor.value?.view.dom });
</script>

<template>
  <div v-if="formDisabled" :class="rootClass" :aria-label="label" aria-disabled="true">
    <div class="w-full min-w-0 whitespace-pre-wrap wrap-anywhere">
      <template v-for="(node, index) in readonlyContent" :key="index">
        <UBadge
          v-if="node.type === tokenType"
          :size="badgeSize()"
          color="primary"
          variant="subtle"
          class="max-w-full rounded-full py-0"
          :label="String(node.attrs?.['label'])"
          :ui="{ label: 'truncate' }"
        />
        <br v-else-if="node.type === breakType" />
        <template v-else>{{ node.text }}</template>
      </template>
    </div>
  </div>
  <UEditor
    v-else
    ref="control"
    :model-value="initialDocument"
    content-type="json"
    :starter-kit="false"
    :image="false"
    :mention="false"
    :placeholder="placeholder"
    :extensions="extensions"
    :handlers="handlers"
    :editor-props="editorProps"
    :ui="{ root: rootClass, content: 'size-auto w-full self-center' }"
    :on-mount="afterMount"
    :on-focus="() => onFocus(true)"
    :on-blur="() => onFocus(false)"
    @update:model-value="update"
  >
    <template #default="{ editor: active }">
      <UEditorSuggestionMenu
        :editor="active"
        :items="items"
        :size="resolvedSize"
        :plugin-key="suggestionId"
        :filter-fields="['label', 'description']"
        :limit="30"
        :suggestion="suggestion"
        :options="{ strategy: 'fixed' }"
        :append-to="() => menuRoot(active)"
      />
      <span
        v-if="showPreview"
        data-expression-preview
        aria-hidden="true"
        class="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap wrap-anywhere text-highlighted"
        :class="appearance.base({ class: 'bg-transparent ring-0 outline-none' })"
        >{{ preview }}</span
      >
    </template>
  </UEditor>
</template>
