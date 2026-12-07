<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';
import {
  Compartment,
  EditorState,
  Prec,
  RangeSet,
  StateEffect,
  StateField,
} from '@codemirror/state';
import {
  Decoration,
  EditorView,
  WidgetType,
  keymap,
  placeholder as editorPlaceholder,
} from '@codemirror/view';
import type { ExpressionToken } from './expression-token';

const props = defineProps<{
  value: string;
  tokens: (source: string) => readonly ExpressionToken[];
  label: string;
  placeholder?: string;
  error?: string;
  disabled?: boolean;
  completionId?: string;
  activeOption?: string;
  maxLength: number;
}>();
const emit = defineEmits<{
  input: [value: string];
  focus: [focused: boolean];
  keydown: [event: KeyboardEvent];
  tag: [token: ExpressionToken];
}>();
const mount = ref<HTMLElement>();
let editor: EditorView | undefined;
let dragged: ExpressionToken | undefined;

class TagWidget extends WidgetType {
  constructor(
    readonly token: ExpressionToken,
    readonly disabled: boolean,
  ) {
    super();
  }
  eq(other: TagWidget) {
    return (
      this.token.from === other.token.from &&
      this.token.to === other.token.to &&
      this.token.label === other.token.label &&
      this.token.title === other.token.title &&
      this.token.source === other.token.source &&
      this.token.value === other.token.value &&
      this.disabled === other.disabled
    );
  }
  override ignoreEvent(event: Event) {
    return event.type !== 'drop' && event.type !== 'dragover';
  }
  toDOM(view: EditorView) {
    const document = view.dom.ownerDocument;
    const chip = document.createElement('span');
    chip.className = 'expression-inline-tag';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'expression-inline-tag__label';
    button.textContent = this.token.label;
    button.title = this.token.title ?? this.token.label;
    button.draggable = !this.disabled;
    button.disabled = this.disabled;
    if (!this.disabled) button.setAttribute('aria-keyshortcuts', 'Backspace Delete');
    button.addEventListener('click', () => emit('tag', this.token));
    button.addEventListener('keydown', (event) => {
      if (event.key !== 'Delete' && event.key !== 'Backspace') return;
      event.preventDefault();
      replace(this.token.from, this.token.to, '', this.token.from);
    });
    button.addEventListener('dragstart', (event) => {
      if (!event.dataTransfer) return;
      dragged = this.token;
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', this.token.source);
    });
    button.addEventListener('dragend', () => {
      dragged = undefined;
    });
    chip.append(button);
    return chip;
  }
}

const refreshTags = StateEffect.define();
function render(state: EditorState) {
  return RangeSet.of(
    props.tokens(state.doc.toString()).map((token) =>
      Decoration.replace({
        widget: new TagWidget(token, Boolean(props.disabled)),
      }).range(token.from, token.to),
    ),
  );
}
const tags = StateField.define({
  create: render,
  update(value, transaction) {
    return transaction.docChanged || transaction.effects.some((effect) => effect.is(refreshTags))
      ? render(transaction.state)
      : value;
  },
  provide: (field) => [
    EditorView.decorations.from(field),
    EditorView.atomicRanges.of((view) => view.state.field(field)),
  ],
});
const attributes = new Compartment();
function editorAttributes() {
  return [
    editorPlaceholder(props.placeholder ?? ''),
    EditorView.editable.of(!props.disabled),
    EditorState.readOnly.of(Boolean(props.disabled)),
    EditorView.contentAttributes.of({
      'aria-label': props.label,
      'aria-multiline': 'true',
      'aria-invalid': String(Boolean(props.error)),
      'aria-autocomplete': 'list',
      ...(props.completionId ? { 'aria-controls': props.completionId } : {}),
      ...(props.activeOption ? { 'aria-activedescendant': props.activeOption } : {}),
      role: 'textbox',
      spellcheck: 'false',
    }),
  ];
}
function drop(event: DragEvent, view: EditorView) {
  if (!dragged || props.disabled) return false;
  event.preventDefault();
  const token = dragged;
  dragged = undefined;
  const at = view.posAtCoords({ x: event.clientX, y: event.clientY });
  if (
    at === null ||
    (at >= token.from && at <= token.to) ||
    view.state.sliceDoc(token.from, token.to) !== token.source
  )
    return true;
  view.dispatch({
    changes: [
      { from: token.from, to: token.to },
      { from: at, insert: token.source },
    ],
    selection: { anchor: at > token.to ? at : at + token.source.length },
    userEvent: 'move.drop',
  });
  view.focus();
  return true;
}
onMounted(() => {
  if (!mount.value) return;
  editor = new EditorView({
    doc: props.value,
    parent: mount.value,
    extensions: [
      EditorView.lineWrapping,
      tags,
      attributes.of(editorAttributes()),
      history(),
      EditorState.changeFilter.of(
        (transaction) =>
          !transaction.docChanged ||
          transaction.newDoc.length <= Math.max(transaction.startState.doc.length, props.maxLength),
      ),
      keymap.of([...defaultKeymap, ...historyKeymap]),
      Prec.highest(
        EditorView.domEventHandlers({
          keydown(event) {
            emit('keydown', event);
            return event.defaultPrevented;
          },
          dragover(event) {
            if (!dragged) return false;
            event.preventDefault();
            return true;
          },
          drop,
        }),
      ),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const value = update.state.doc.toString();
          if (value !== props.value) emit('input', value);
        }
        if (update.focusChanged) emit('focus', update.view.hasFocus);
      }),
    ],
  });
});
watch(
  () => props.value,
  (value) => {
    if (editor && editor.state.doc.toString() !== value)
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
  },
);
watch(
  () => props.tokens,
  () => editor?.dispatch({ effects: refreshTags.of(null) }),
);
watch(
  () => [
    props.label,
    props.placeholder,
    props.error,
    props.disabled,
    props.completionId,
    props.activeOption,
  ],
  () =>
    editor?.dispatch({
      effects: [attributes.reconfigure(editorAttributes()), refreshTags.of(null)],
    }),
);
onBeforeUnmount(() => editor?.destroy());

function replace(from: number, to: number, value: string, anchor: number) {
  if (!editor || props.disabled) return;
  editor.dispatch({
    changes: { from, to, insert: value },
    selection: { anchor },
    userEvent: 'input',
  });
  editor.focus();
}
function focus(all = false) {
  if (!editor || props.disabled) return;
  if (all) editor.dispatch({ selection: { anchor: 0, head: editor.state.doc.length } });
  editor.focus();
}
function selection() {
  const range = editor?.state.selection.main;
  return range && { start: range.from, end: range.to };
}
defineExpose({ focus, selection, replace, element: () => editor?.contentDOM });
</script>

<template>
  <div ref="mount" class="expression-text-editor min-w-0 grow" />
</template>

<style scoped>
.expression-text-editor :deep(.cm-editor) {
  font: inherit;
  outline: none;
}
.expression-text-editor :deep(.cm-content) {
  min-height: var(--expression-content-height);
  min-inline-size: 0;
  padding: var(--expression-content-padding);
  color: var(--ink);
  caret-color: var(--ink);
  font: inherit;
}
.expression-text-editor :deep(.cm-line) {
  padding: 0;
  overflow-wrap: anywhere;
}
.expression-text-editor :deep(.cm-scroller) {
  overflow: visible;
  font: inherit;
}
.expression-text-editor :deep(.cm-widgetBuffer) {
  /* Keep the zero-width caret buffers within the text line at regular input sizes. */
  vertical-align: text-bottom;
}
.expression-text-editor :deep(.expression-inline-tag) {
  display: inline-flex;
  align-items: baseline;
  background: color-mix(in srgb, var(--brand) 16%, var(--surface));
  color: var(--ink);
  max-inline-size: calc(100% - 4px);
  margin-inline: 2px;
  vertical-align: baseline;
  border-radius: var(--radius-sm);
  line-height: inherit;
}
.expression-text-editor :deep(.expression-inline-tag__label) {
  min-inline-size: 0;
  max-inline-size: 100%;
  border: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: pre;
  padding: 0 4px;
  line-height: inherit;
}
.expression-text-editor :deep(.expression-inline-tag__label:not(:disabled)) {
  cursor: grab;
}
.expression-text-editor :deep(.expression-inline-tag__label:active:not(:disabled)) {
  cursor: grabbing;
}
.expression-text-editor :deep(.expression-inline-tag button:focus-visible) {
  outline: 1px solid var(--ui-accent);
  outline-offset: -1px;
}
</style>
