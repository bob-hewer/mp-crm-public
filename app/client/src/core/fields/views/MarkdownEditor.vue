<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, ref, watch } from 'vue';
import type { Editor } from '@tiptap/vue-3';
import UEditor from '@nuxt/ui/components/Editor.vue';
import UEditorDragHandle from '@nuxt/ui/components/EditorDragHandle.vue';
import UEditorSuggestionMenu from '@nuxt/ui/components/EditorSuggestionMenu.vue';
import UEditorToolbar from '@nuxt/ui/components/EditorToolbar.vue';
import type { EditorSuggestionMenuItem, EditorToolbarItem } from '@nuxt/ui';
import { richTextBlocksPort } from '../rich-text-blocks';
import { useLabels } from '@core/i18n/use-labels';
import { requireInjection } from '@core/runtime/injection';
import {
  TaskMarkdownCallout,
  TaskMarkdownHighlight,
  legacyTaskMarkdown,
  markdownToneLabel,
  markdownTones,
  taskMarkdownCaptions,
  type MarkdownTone,
} from './task-markdown-extensions';
import type { ControlProps } from './control-props';
import { documentFieldSurface, documentTaskCheckboxes } from './document-field-surface';
import './rich-text-document.css';

const props = withDefaults(
  defineProps<
    ControlProps & { legacy?: unknown; visual?: boolean; toolbarTarget?: HTMLElement | null }
  >(),
  { visual: true },
);
const emit = defineEmits<{ change: [text: string]; activate: [] }>();
const MarkdownSourceEditor = defineAsyncComponent(() => import('./MarkdownSourceEditor.vue'));
const labels = useLabels();
const { t } = labels;
const blocks = requireInjection(richTextBlocksPort);
const editable = computed(() => !props.disabled && !props.readOnly);
const raw = computed(() => editable.value && !props.visual);
const native = ref<{ editor?: Editor }>();
const editor = computed(() => native.value?.editor);
const host = ref<HTMLElement>();
const focused = ref(false);
const sourceOpened = ref(raw.value);
let hasEdited = false;
const storedMarkdown = legacyTaskMarkdown(blocks.extensions);
function read() {
  return storedMarkdown(String(props.input), hasEdited ? undefined : props.legacy);
}
const draft = ref(read());
const initialText = draft.value;
function write(value: string) {
  if (value === draft.value || !editable.value) return;
  hasEdited = true;
  draft.value = value;
  emit('change', value);
}
watch(
  [() => props.input, () => props.legacy, () => props.resetKey],
  ([, , resetKey], [, , priorReset]) => {
    if (resetKey !== priorReset) hasEdited = false;
    draft.value = read();
  },
);
let rendered: string | undefined;
watch([editor, draft], ([target, value]) => {
  if (!target || value === rendered || target.getMarkdown() === value) return;
  if (target.isInitialized || value !== initialText) {
    // Programmatic refreshes must not normalize or save the user's source.
    target.commands.setContent(value, { contentType: 'markdown', emitUpdate: false });
    rendered = value;
  }
});
function updateMarkdown(value: string) {
  const target = editor.value;
  if (!target || !target.isInitialized || raw.value) return;
  rendered = value;
  write(value);
}
watch(editable, (value) => editor.value?.setEditable(value, false));
function focusSource() {
  if (raw.value) host.value?.querySelector<HTMLElement>('.cm-content')?.focus();
}
watch(raw, async (source) => {
  if (source) sourceOpened.value = true;
  await nextTick();
  if (!editable.value) return;
  if (source) focusSource();
  else host.value?.querySelector<HTMLElement>('.task-markdown-document')?.focus();
});

const editorProps = computed<Editor['options']['editorProps']>(() => ({
  attributes: {
    ...(props.id && !raw.value ? { id: props.id } : {}),
    role: 'textbox',
    'aria-multiline': 'true',
    'aria-label': props.label ?? t('taskDescriptionLabel'),
    'aria-invalid': String(Boolean(props.invalid)),
    'aria-readonly': String(!editable.value),
    'aria-describedby': props.describedBy ?? '',
    ...(editable.value ? { tabindex: '0' } : {}),
    class: 'task-markdown-document w-full min-w-0 caret-current outline-none whitespace-pre-wrap',
  },
}));
watch(editorProps, (value) => editor.value?.setOptions({ editorProps: value }));
watch(labels.locale, () => {
  if (editor.value) editor.value.view.dispatch(editor.value.state.tr);
});
const extensions = [
  ...blocks.extensions,
  documentTaskCheckboxes,
  TaskMarkdownHighlight,
  TaskMarkdownCallout,
  taskMarkdownCaptions(t),
];
const surface = computed(() =>
  documentFieldSurface(props, focused.value, 'block w-full min-h-8 wrap-anywhere'),
);

type PaletteItem = { tone: MarkdownTone; panel?: boolean };
const handlers = {
  taskMarker: {
    canExecute: (target: Editor) => target.can().setMark('taskMarkdownHighlight'),
    isActive: (target: Editor, item: PaletteItem) =>
      target.isActive('taskMarkdownHighlight', { tone: item.tone }),
    execute: (target: Editor, item: PaletteItem) =>
      target.chain().focus().toggleMark('taskMarkdownHighlight', { tone: item.tone }),
  },
  taskCallout: {
    canExecute: (target: Editor) => target.can().toggleWrap('taskMarkdownCallout'),
    isActive: (target: Editor, item: PaletteItem) =>
      target.isActive('taskMarkdownCallout', { tone: item.tone, panel: item.panel }),
    execute: (target: Editor, item: PaletteItem) =>
      target
        .chain()
        .focus()
        .toggleWrap('taskMarkdownCallout', { tone: item.tone, panel: item.panel }),
  },
};
const paletteItems = computed(() =>
  markdownTones.flatMap((tone) => [
    {
      kind: 'taskMarker' as const,
      tone,
      label: `${t('taskMarkdownMarker')} · ${markdownToneLabel(t, tone)}`,
      icon: 'i-tabler-highlight',
    },
    {
      kind: 'taskCallout' as const,
      tone,
      panel: false,
      label: `${t('taskMarkdownCallout')} · ${markdownToneLabel(t, tone)}`,
      icon: 'i-tabler-blockquote',
    },
    {
      kind: 'taskCallout' as const,
      tone,
      panel: true,
      label: `${t('taskMarkdownBlock')} · ${markdownToneLabel(t, tone)}`,
      icon: 'i-tabler-square',
    },
  ]),
);
const suggestions = computed<EditorSuggestionMenuItem[]>(() => [
  ...blocks.suggestions,
  ...paletteItems.value,
]);
const toolbar = computed<EditorToolbarItem<typeof handlers>[][]>(() => [
  [
    { kind: 'mark', mark: 'bold', icon: 'i-tabler-bold', 'aria-label': t('taskMarkdownBold') },
    {
      kind: 'mark',
      mark: 'italic',
      icon: 'i-tabler-italic',
      'aria-label': t('taskMarkdownItalic'),
    },
    {
      kind: 'mark',
      mark: 'strike',
      icon: 'i-tabler-strikethrough',
      'aria-label': t('taskMarkdownStrike'),
    },
    { kind: 'mark', mark: 'code', icon: 'i-tabler-code', 'aria-label': t('taskMarkdownCode') },
  ],
  [
    {
      icon: 'i-tabler-heading',
      'aria-label': t('taskMarkdownHeading'),
      items: blocks.suggestions.filter((item) => 'kind' in item && item.kind === 'heading'),
    },
    {
      icon: 'i-tabler-list',
      'aria-label': t('list'),
      items: blocks.suggestions.filter(
        (item) =>
          'kind' in item && ['orderedList', 'bulletList', 'taskList'].includes(String(item.kind)),
      ),
    },
    {
      icon: 'i-tabler-highlight',
      'aria-label': t('taskMarkdownMarker'),
      items: paletteItems.value.filter((item) => item.kind === 'taskMarker'),
    },
    {
      icon: 'i-tabler-blockquote',
      'aria-label': t('taskMarkdownCallout'),
      items: paletteItems.value.filter((item) => item.kind === 'taskCallout'),
    },
    { kind: 'codeBlock', icon: 'i-tabler-file-code', 'aria-label': t('taskMarkdownCode') },
    { kind: 'horizontalRule', icon: 'i-tabler-separator', 'aria-label': t('richTextDivider') },
  ],
]);
</script>

<template>
  <div
    ref="host"
    class="min-w-0"
    data-drag-feedback="native"
    @focusin="editable && emit('activate')"
  >
    <UEditor
      ref="native"
      v-show="!raw"
      v-slot="{ editor: active }"
      :model-value="initialText"
      content-type="markdown"
      :editor-props="editorProps"
      :editable="editable"
      :extensions="extensions"
      :handlers="handlers"
      :image="false"
      :mention="false"
      :placeholder="{ placeholder: t('taskDescriptionPlaceholder'), showOnlyWhenEditable: true }"
      class="rich-text-document task-markdown-visual"
      :class="{ 'rich-text-document--read': !editable }"
      :ui="{ root: surface }"
      :on-focus="() => (focused = true)"
      :on-blur="() => (focused = false)"
      @update:model-value="updateMarkdown"
    >
      <UEditorSuggestionMenu
        v-if="editable && !raw"
        :editor="active"
        :items="suggestions"
        size="sm"
      />
      <UEditorDragHandle
        v-if="editable && !raw"
        :editor="active"
        :icon="'i-tabler-grip-vertical'"
        :aria-label="t('fieldsMoveBlock')"
      />
      <Teleport v-if="editable && !raw" :to="toolbarTarget ?? 'body'" :disabled="!toolbarTarget">
        <UEditorToolbar
          :editor="active"
          :items="toolbar"
          :aria-label="t('taskMarkdownToolbar')"
          size="sm"
          class="task-format-bar"
        />
      </Teleport>
    </UEditor>
    <MarkdownSourceEditor
      v-if="sourceOpened"
      v-show="raw"
      v-bind="$props"
      :input="draft"
      :id="raw ? id : undefined"
      :legacy="undefined"
      :visual="false"
      @vue:mounted="focusSource"
      @change="write"
    />
  </div>
</template>

<style>
.task-markdown-document pre[data-code-caption]::before,
.task-markdown-callout[data-callout-caption]::before {
  display: block;
  color: var(--ui-text-muted);
  font-size: var(--text-xs);
}

.task-markdown-document pre[data-code-caption]::before {
  content: attr(data-code-caption);
}

.task-markdown-callout[data-callout-caption]::before {
  content: attr(data-callout-caption);
}

.task-markdown-marker {
  color: inherit;
  background: color-mix(in srgb, var(--ui-warning) 20%, transparent);
}

.task-markdown-callout {
  border-inline-start: 2px solid var(--ui-border-accented);
  padding-inline-start: calc(var(--spacing) * 2);
}

.task-markdown-document .md-info {
  --markdown-tone: var(--ui-info);
}
.task-markdown-document .md-warning {
  --markdown-tone: var(--ui-warning);
}
.task-markdown-document .md-success {
  --markdown-tone: var(--ui-success);
}
.task-markdown-document .md-danger {
  --markdown-tone: var(--ui-error);
}

.task-markdown-marker:is(.md-info, .md-warning, .md-success, .md-danger),
.task-markdown-callout.md-block {
  background: color-mix(in srgb, var(--markdown-tone, var(--ui-border-accented)) 15%, transparent);
}

.task-markdown-callout.md-callout {
  border-inline-start-color: var(--markdown-tone, var(--ui-border-accented));
}
</style>
