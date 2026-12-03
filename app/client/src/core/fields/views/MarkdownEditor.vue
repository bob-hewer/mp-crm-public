<script setup lang="ts">
import { commandIcon } from './markdown-command-icon';
import { autocompletion, closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { defaultKeymap, history, historyKeymap } from '@codemirror/commands';

import { syntaxTree } from '@codemirror/language';
import { Compartment, EditorState, Transaction } from '@codemirror/state';
import { drawSelection, EditorView, keymap, placeholder } from '@codemirror/view';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import UButton from '@nuxt/ui/components/Button.vue';
import type { JSONContent } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import StarterKit from '@tiptap/starter-kit';
import { computed, onBeforeUnmount, onMounted, shallowRef, useTemplateRef, watch } from 'vue';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import { richTextBlocksPort } from '../rich-text-blocks';
import type { ControlProps } from './control-props';
import {
  applyMarkdownFormat,
  canApplyMarkdownFormat,
  formatActive,
  inlineFormat,
} from './markdown-formatting';
import {
  liveMarkdown,
  deletePair,
  enterFenceBody,
  markdownPairs,
  markdownSlashCommands,
  markdownCommands,
  markdownLabels,
  markdownPreviewLabels,
  type MarkdownCommand,
  visualMarkdown,
  taskMarkdownLanguage,
} from './markdown-live-preview';

const props = defineProps<
  ControlProps & { legacy?: unknown; visual?: boolean; toolbarTarget?: HTMLElement | null }
>();
const emit = defineEmits<{ change: [text: string]; activate: [] }>();
const labels = useLabels();
const blocks = requireInjection(richTextBlocksPort);
const host = useTemplateRef('host');
const pendingFormat = shallowRef<MarkdownCommand>();
const editorState = shallowRef<EditorState>();
const previewLabels = computed(() => markdownPreviewLabels(labels.t));

const editable = computed(() => !props.disabled && !props.readOnly);
const access = new Compartment();
const mode = new Compartment();
const preview = new Compartment();
let view: EditorView | undefined;
let edited = false;
let legacyMarkdown: MarkdownManager | undefined;

const groups = computed(() => {
  const result = new Map<string, MarkdownCommand[]>();
  for (const command of markdownCommands(blocks.suggestions, (key) => labels.t(key))) {
    if (command.kind === 'paragraph') continue;
    const key = ['bulletList', 'orderedList', 'taskList'].includes(command.kind)
      ? 'list'
      : command.kind;
    const group = result.get(key) ?? [];
    group.push(command);
    result.set(key, group);
  }
  return [...result.entries()];
});
function retainLegacyMentions(node: JSONContent): JSONContent {
  if (node.type === 'mention') {
    const { label, id, mentionSuggestionChar } = node.attrs ?? {};
    const name = typeof label === 'string' ? label : typeof id === 'string' ? id : '';
    const prefix = typeof mentionSuggestionChar === 'string' ? mentionSuggestionChar : '@';
    return { type: 'text', text: prefix + name };
  }
  return node.content ? { ...node, content: node.content.map(retainLegacyMentions) } : node;
}

function readText() {
  const { input, legacy } = props;
  if (
    edited ||
    input !== '' ||
    !legacy ||
    typeof legacy !== 'object' ||
    !('type' in legacy) ||
    legacy.type !== 'doc'
  ) {
    return String(input);
  }
  legacyMarkdown ??= new MarkdownManager({ extensions: [StarterKit, ...blocks.extensions] });
  return legacyMarkdown.serialize(retainLegacyMentions(legacy as JSONContent));
}

function accessExtensions() {
  return [
    EditorState.readOnly.of(!editable.value),
    EditorView.editable.of(editable.value),
    placeholder(labels.t('taskDescriptionPlaceholder')),
    EditorView.contentAttributes.of({
      ...(props.id ? { id: props.id } : {}),
      'aria-label': props.label ?? labels.t('taskDescriptionLabel'),
      'aria-invalid': String(Boolean(props.invalid)),
      ...(props.describedBy ? { 'aria-describedby': props.describedBy } : {}),
    }),
  ];
}

function visualInput(editor: EditorView, from: number, to: number, input: string) {
  if (editor.state.readOnly) return false;
  const command = pendingFormat.value;
  const node = syntaxTree(editor.state).resolveInner(from, -1);
  const text =
    node.name === 'CodeText' || node.name === 'InlineCode' || command?.kind === 'Code'
      ? input
      : input.replace(/([\\`*_~=#>\[\]|!+.\-()<>])/gu, '\\$1');
  if (!command && text === input) return false;
  const opening = command?.prefix.slice(0, command.cursor) ?? '';
  const ending = command?.prefix.slice(command.cursor) ?? '';
  pendingFormat.value = undefined;
  editor.dispatch({
    changes: { from, to, insert: opening + text + ending },
    selection: { anchor: from + opening.length + text.length },
    userEvent: 'input.type',
  });
  return true;
}
function modeExtensions() {
  if (!props.visual)
    return [
      markdownPairs,
      closeBrackets(),
      keymap.of(closeBracketsKeymap),
      autocompletion({
        icons: false,
        optionClass: (option) =>
          'tone' in option && option.tone ? 'md-option md-' + String(option.tone) : '',
        addToOptions: [{ position: 20, render: commandIcon }],
        override: [markdownSlashCommands(blocks.suggestions, (key) => labels.t(key))],
      }),
    ];
  return [
    visualMarkdown.of(true),
    drawSelection(),
    EditorState.transactionFilter.of((tr) => {
      if (!tr.isUserEvent('select.pointer') || !tr.selection?.main.empty) return tr;
      const { head } = tr.selection.main;
      const line = tr.newDoc.lineAt(head);
      const prefix = /^ {0,3}#{1,6}[ \t]+/.exec(line.text);
      if (!prefix) return tr;
      const contentStart = line.from + prefix[0].length;
      if (head >= contentStart) return tr;
      const node = syntaxTree(tr.startState).resolveInner(line.from + line.text.indexOf('#'), 1);
      if (!node.name.startsWith('ATXHeading') && !node.parent?.name.startsWith('ATXHeading'))
        return tr;
      return [tr, { selection: { anchor: contentStart }, sequential: true }];
    }),
    EditorView.inputHandler.of(visualInput),
    EditorView.domEventHandlers({
      paste(event, editor) {
        const text = event.clipboardData?.getData('text/plain');
        if (!text) return false;
        const { from, to } = editor.state.selection.main;
        return visualInput(editor, from, to, text);
      },
    }),
  ];
}
function commandColour(tone: string) {
  if (tone === 'danger') return 'error';
  if (tone === 'success' || tone === 'info' || tone === 'warning') return tone;
  return 'neutral';
}
function format(command: MarkdownCommand) {
  if (!view || !editable.value || !canApplyMarkdownFormat(view.state, command)) return;
  if (
    inlineFormat(command) &&
    view.state.selection.main.empty &&
    !formatActive(view.state, command)
  ) {
    pendingFormat.value = pendingFormat.value?.prefix === command.prefix ? undefined : command;
  } else {
    pendingFormat.value = undefined;
    applyMarkdownFormat(view, command);
  }
  view.focus();
}
function isActive(command: MarkdownCommand) {
  return (
    pendingFormat.value?.prefix === command.prefix ||
    Boolean(editorState.value && formatActive(editorState.value, command))
  );
}
function available(command: MarkdownCommand) {
  return !editorState.value || canApplyMarkdownFormat(editorState.value, command);
}
function restoreFocus(event: Event) {
  event.preventDefault();
  view?.focus();
}
onMounted(() => {
  if (!host.value) return;
  view = new EditorView({
    parent: host.value,
    doc: readText(),
    extensions: [
      taskMarkdownLanguage,
      history(),

      keymap.of([
        { key: 'Enter', run: enterFenceBody },
        { key: 'Backspace', run: deletePair },
        { key: 'Delete', run: (view) => deletePair(view, true) },

        ...defaultKeymap,
        ...historyKeymap,
      ]),
      liveMarkdown,
      EditorView.lineWrapping,
      preview.of(markdownLabels.of(previewLabels.value)),
      access.of(accessExtensions()),
      mode.of(modeExtensions()),
      EditorView.updateListener.of((update) => {
        editorState.value = update.state;
        if (update.selectionSet) pendingFormat.value = undefined;
        if (
          !editable.value ||
          !update.docChanged ||
          update.transactions.some((entry) => entry.annotation(Transaction.addToHistory) === false)
        )
          return;
        edited = true;
        emit('change', update.state.doc.toString());
      }),
    ],
  });
  editorState.value = view.state;
});

watch(
  () => [props.input, props.legacy, props.resetKey] as const,
  ([, , resetKey], [, , previousReset]) => {
    if (resetKey !== previousReset) edited = false;
    const text = readText();
    if (!view || view.state.doc.toString() === text) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      annotations: Transaction.addToHistory.of(false),
    });
  },
);
watch([() => props.visual, editable], ([visual], [previousVisual]) => {
  view?.dispatch({
    effects: [access.reconfigure(accessExtensions()), mode.reconfigure(modeExtensions())],
  });
  pendingFormat.value = undefined;
  if (visual !== previousVisual && editable.value) view?.focus();
});
watch([() => props.invalid, () => props.describedBy, () => props.label], () => {
  view?.dispatch({ effects: access.reconfigure(accessExtensions()) });
});
watch(previewLabels, (labels) => {
  view?.dispatch({
    effects: [
      access.reconfigure(accessExtensions()),
      mode.reconfigure(modeExtensions()),
      preview.reconfigure(markdownLabels.of(labels)),
    ],
  });
});

onBeforeUnmount(() => view?.destroy());
</script>

<template>
  <div
    class="task-markdown min-w-0"
    :class="{ 'task-markdown--visual': visual }"
    @focusin="editable && emit('activate')"
  >
    <div ref="host" />
    <Teleport v-if="visual && editable" :to="toolbarTarget ?? 'body'" :disabled="!toolbarTarget">
      <div role="toolbar" :aria-label="labels.t('taskMarkdownToolbar')" class="task-format-bar">
        <template v-for="[kind, group] in groups" :key="kind">
          <UDropdownMenu
            v-if="group.length > 1"
            :modal="false"
            :content="{ onCloseAutoFocus: restoreFocus }"
            :items="
              group.map((command) => ({
                label: command.label,
                icon: command.icon,
                color: commandColour(command.tone),
                type: 'checkbox' as const,
                checked: isActive(command),
                disabled: !available(command),
                onSelect: () => format(command),
              }))
            "
          >
            <UButton
              size="xs"
              type="button"
              variant="ghost"
              color="neutral"
              :icon="(group.find(isActive) ?? group[0]!).icon"
              :aria-pressed="group.some(isActive)"
              :disabled="!group.some(available)"
              :aria-label="
                kind === 'list'
                  ? labels.t('list')
                  : kind === 'heading'
                    ? labels.t('taskMarkdownHeading')
                    : group[0]!.label
              "
              @mousedown.prevent
            />
          </UDropdownMenu>
          <UButton
            v-else
            type="button"
            size="xs"
            variant="ghost"
            color="neutral"
            :icon="group[0]!.icon"
            :aria-label="group[0]!.label"
            :title="group[0]!.label"
            :aria-pressed="isActive(group[0]!)"
            :disabled="!available(group[0]!)"
            @mousedown.prevent
            @click="format(group[0]!)"
          />
        </template>
      </div>
    </Teleport>
  </div>
</template>

<style>
.task-markdown .cm-editor {
  min-height: 24px;
  color: var(--ui-text);
  font-size: 0.9375rem;
  line-height: 1.6;
}

.task-markdown .cm-editor.cm-focused {
  outline: none;
}

.task-markdown .cm-content {
  padding: 0;
  font: inherit;
  caret-color: var(--ui-text);
}

.task-markdown .cm-line {
  padding-inline: 0;
}
.task-markdown .cm-scroller {
  font-family: inherit;
}
.task-markdown .cm-line.md-list-item {
  padding-inline-start: calc(0.75rem * var(--md-list-depth));
}
.task-markdown .cm-line.md-block-start,
.task-markdown .cm-line:not(:first-child)[class*='md-preview-heading'] {
  padding-block-start: 0.3rem;
}
.task-markdown--visual .cm-content {
  caret-color: transparent;
}
.task-markdown--visual .cm-cursor {
  /* The content starts flush with the scrollport; keep the full stroke inside it. */
  margin-left: 0;
  border-left-color: var(--ui-text);
}

.task-markdown .cm-placeholder {
  color: var(--ui-text-dimmed);
}

.task-markdown .cm-tooltip-autocomplete,
.task-markdown .cm-tooltip.task-markdown-tooltip {
  border: 1px solid var(--ui-border);
  border-radius: 8px;
  background: var(--ui-bg-elevated);
  color: var(--ui-text);
  padding: 4px;
  z-index: 2;
}

.task-markdown .cm-tooltip.task-markdown-tooltip {
  max-width: min(24rem, calc(100vw - 1rem));
  padding: 0;
  box-shadow: 0 4px 14px rgb(0 0 0 / 22%);
}

.task-markdown .md-code-header,
.task-markdown .cm-completionDetail {
  font: 0.75rem var(--font-mono);
  color: var(--ui-text-muted);
}
.task-markdown .cm-tooltip-autocomplete {
  min-width: min(16rem, 80vw);
  box-shadow: 0 6px 24px rgb(0 0 0 / 24%);
}
.task-markdown .cm-tooltip-autocomplete > ul > li {
  display: flex;
  justify-content: flex-start;
  align-items: center;
  gap: 1rem;
  padding: 4px 8px;
  border-radius: 4px;
}

.task-markdown .cm-tooltip-autocomplete > ul > li[aria-selected='true'] {
  background: var(--ui-bg-accented);
  color: var(--ui-text-highlighted);
}

.task-markdown .cm-completionIcon {
  display: none;
}

.task-markdown [class*='md-preview-heading'],
.task-markdown .md-preview-strong {
  font-weight: 700;
}

.task-markdown .md-preview-heading-1 {
  font-size: 1.4em;
}

.task-markdown :is(.md-preview-heading-2, .md-preview-heading-3) {
  font-size: 1.2em;
}

.task-markdown .md-preview-emphasis {
  font-style: italic;
}

.task-markdown .md-preview-highlight {
  background: color-mix(in srgb, #eab308 40%, transparent);
}
.task-markdown .md-preview-strike {
  text-decoration: line-through;
}

.task-markdown .md-preview-link {
  color: var(--ui-primary);
  text-decoration: underline;
}

.task-markdown .md-preview-quote {
  color: var(--ui-text-muted);
}

.task-markdown .cm-line.md-preview-code-line {
  background: var(--ui-bg-elevated);
  border-inline-start: 2px solid var(--ui-border-accented);
  padding-inline: 0.75rem;
  font-family: var(--font-mono);
}
.task-markdown .md-preview-code {
  border: 1px solid var(--ui-border);
  border-radius: 0.3em;
  padding-inline: 0.2em;
  font-family: var(--font-mono);
  background: var(--ui-bg-elevated);
}

.task-markdown .md-preview-checkbox {
  appearance: auto;
  vertical-align: middle;
  opacity: 1;
}

.task-markdown .md-preview-separator {
  display: inline-block;
  width: 100%;
  border-top: 1px solid var(--ui-border);
  vertical-align: middle;
}
.task-markdown .md-command-icon {
  flex: none;
  width: 1rem;
  height: 1rem;
  color: var(--ui-text-muted);
}
.task-markdown .cm-tooltip-autocomplete > ul > li {
  min-height: 30px;
  gap: 0.625rem;
  padding-inline: 0.625rem;
}
.task-markdown .md-info {
  --md-tone: var(--ui-info);
}
.task-markdown .md-warning {
  --md-tone: var(--ui-warning);
}
.task-markdown .md-success {
  --md-tone: var(--ui-success);
}
.task-markdown .md-tint {
  background: color-mix(in srgb, var(--md-tone) 22%, transparent);
}
.task-markdown .cm-line.md-callout {
  border-inline-start: 3px solid var(--md-tone);
  padding-inline: 0.65rem;
}
.task-markdown .cm-line.md-block {
  padding-inline: 0.65rem;
}
.task-markdown .md-note {
  --md-tone: var(--ui-text-muted);
}
.task-markdown .cm-tooltip-autocomplete .md-option .cm-completionLabel {
  color: var(--md-tone);
}
.task-markdown .cm-tooltip-autocomplete .md-option .md-command-icon {
  color: var(--md-tone);
  background: color-mix(in srgb, var(--md-tone) 15%, transparent);
  border-radius: 4px;
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--md-tone) 15%, transparent);
}
.task-format-bar {
  display: flex;
  flex-wrap: nowrap;
  overflow-x: auto;
  align-items: center;
  justify-content: center;
  gap: 2px;
  padding: 3px;
  border: 1px solid var(--ui-border);
  border-radius: 8px;
  background: var(--ui-bg-elevated);
  box-shadow: 0 3px 10px rgb(0 0 0 / 18%);
}
.task-format-bar [aria-pressed='true'] {
  color: var(--ui-primary);
  background: var(--ui-bg-accented);
}
.task-markdown .md-danger {
  --md-tone: var(--ui-error);
}
.task-format-anchor > .task-format-bar {
  position: absolute;
  inset-inline-end: 0;
  top: 50%;
  transform: translateY(-50%);
  max-width: 100%;
  width: max-content;
  justify-content: flex-start;
  z-index: 2;
}
.task-format-bar > button {
  flex: 0 0 1.75rem;
  width: 1.75rem;
  justify-content: center;
  padding-inline: 0;
}
</style>
