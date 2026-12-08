<script setup lang="ts">
import { translateUi } from '@core/i18n/ui-text';
import { useUiText } from '@core/i18n/ui-text';
import { computed, ref, shallowRef, watch } from 'vue';
import UEditor from '@nuxt/ui/components/Editor.vue';
import UEditorToolbar from '@nuxt/ui/components/EditorToolbar.vue';
import UEditorSuggestionMenu from '@nuxt/ui/components/EditorSuggestionMenu.vue';
import UEditorDragHandle from '@nuxt/ui/components/EditorDragHandle.vue';
import './rich-text-document.css';
import type { EditorToolbarItem } from '@nuxt/ui';
import type { Editor, JSONContent } from '@tiptap/core';
import { richTextBlocksPort } from '../rich-text-blocks';
import { requireInjection } from '@core/runtime/injection';
import type { ControlProps } from './control-props';
import type { ControlDraft } from '@core/forms/record-draft';
import RecordLinkPicker from './RecordLinkPicker.vue';
import { useRouter } from 'vue-router';
import { recordOpenRoute } from '@core/routing/routes';
import { useLabels } from '@core/i18n/use-labels';
import { sameValue } from '@core/records/value-equality';
import { documentFieldSurface, documentTaskCheckboxes } from './document-field-surface';
const uiText = useUiText();
defineOptions({ inheritAttrs: false });
const router = useRouter();
const props = defineProps<ControlProps>();
const labels = useLabels();
const editorControl = shallowRef<{ editor?: Editor }>();
const editable = computed(() => !props.disabled && !props.readOnly);
const focused = ref(false);
const surface = computed(() => documentFieldSurface(props, focused.value, 'relative w-full p-0'));
watch(editable, (value) => editorControl.value?.editor?.setEditable(value, false));
watch(
  [() => props.invalid, () => props.describedBy],
  ([invalid, describedBy]) => {
    const editor = editorControl.value?.editor;
    if (!editor) return;
    // Nuxt's editor consumes editorProps only when it creates the TipTap view.
    // Preserve its classes and input attributes while refreshing validation.
    const options = editor.options.editorProps;
    const attributes = options.attributes;
    editor.setOptions({
      editorProps: {
        ...options,
        attributes: {
          ...(typeof attributes === 'function' ? attributes(editor.state) : attributes),
          'aria-invalid': String(Boolean(invalid)),
          'aria-describedby': describedBy ?? '',
        },
      },
    });
  },
  { flush: 'post' },
);
const emit = defineEmits<{
  change: [value: string | boolean];
  pending: [value?: ControlDraft];
  activate: [];
}>();
function activate() {
  if (props.disabled || props.readOnly) return;
  emit('activate');
}
const blocks = requireInjection(richTextBlocksPort);
const extensions = [...blocks.extensions, documentTaskCheckboxes];
const content = computed<JSONContent>((previous) => {
  const next: JSONContent = props.input
    ? (JSON.parse(String(props.input)) as JSONContent)
    : { type: 'doc', content: [{ type: 'paragraph' }] };
  // StarterKit adds a paragraph after a terminal block so typing can continue.
  // Include it in the editor input so opening a stored document cannot emit an edit.
  if (next.type === 'doc' && next.content?.at(-1)?.type !== 'paragraph')
    next.content = [...(next.content ?? []), { type: 'paragraph' }];
  return previous && sameValue(previous, next) ? previous : next;
});
function updateContent(next: JSONContent) {
  if (sameValue(next, content.value)) return;
  const [first] = next.content ?? [];
  if (
    !props.input &&
    (!first || (next.content?.length === 1 && first.type === 'paragraph' && !first.content?.length))
  )
    return;
  emit('change', JSON.stringify(next));
}
const toolbar: EditorToolbarItem[][] = [
  [
    {
      kind: 'mark',
      mark: 'bold',
      icon: 'i-tabler-bold',
      get 'aria-label'() {
        return translateUi('taskMarkdownBold');
      },
    },
    {
      kind: 'mark',
      mark: 'underline',
      icon: 'i-tabler-underline',
      get 'aria-label'() {
        return translateUi('taskMarkdownUnderline');
      },
    },
    {
      kind: 'mark',
      mark: 'italic',
      icon: 'i-tabler-italic',
      get 'aria-label'() {
        return translateUi('taskMarkdownItalic');
      },
    },
    {
      kind: 'mark',
      mark: 'strike',
      icon: 'i-tabler-strikethrough',
      get 'aria-label'() {
        return translateUi('taskMarkdownStrike');
      },
    },
    {
      kind: 'mark',
      mark: 'code',
      icon: 'i-tabler-code',
      get 'aria-label'() {
        return translateUi('taskMarkdownCode');
      },
    },
    {
      kind: 'link',
      icon: 'i-tabler-link',
      get 'aria-label'() {
        return translateUi('taskMarkdownLink');
      },
    },
  ],
  [
    {
      kind: 'heading',
      level: 2,
      icon: 'i-tabler-h-2',
      get 'aria-label'() {
        return translateUi('taskMarkdownHeading');
      },
    },
    {
      kind: 'bulletList',
      icon: 'i-tabler-list',
      get 'aria-label'() {
        return translateUi('list');
      },
    },
    {
      kind: 'orderedList',
      icon: 'i-tabler-list-numbers',
      get 'aria-label'() {
        return translateUi('richTextNumberedList');
      },
    },
    {
      kind: 'taskList',
      icon: 'i-tabler-list-check',
      get 'aria-label'() {
        return translateUi('richTextTaskList');
      },
    },
    {
      kind: 'blockquote',
      icon: 'i-tabler-blockquote',
      get 'aria-label'() {
        return translateUi('richTextQuote');
      },
    },
    {
      kind: 'undo',
      icon: 'i-tabler-arrow-back-up',
      get 'aria-label'() {
        return translateUi('richTextUndo');
      },
    },
    {
      kind: 'redo',
      icon: 'i-tabler-arrow-forward-up',
      get 'aria-label'() {
        return translateUi('richTextRedo');
      },
    },
  ],
];
</script>
<template>
  <div class="min-w-0 w-full" data-drag-feedback="native" @focusin="activate">
    <UEditor
      ref="editorControl"
      v-bind="$attrs"
      v-slot="{ editor }"
      :id="id"
      :model-value="content"
      content-type="json"
      :autofocus="false"
      :editor-props="{
        attributes: {
          role: 'textbox',
          'aria-multiline': 'true',
          'aria-label': label ?? (objectKey ? labels.field(objectKey, field.key) : field.key),
          'aria-readonly': String(Boolean(disabled || readOnly)),
          'aria-invalid': String(Boolean(invalid)),
          'aria-describedby': describedBy ?? '',
        },
      }"
      :editable="editable"
      :starter-kit="{ link: { openOnClick: Boolean(readOnly) } }"
      :extensions="extensions"
      :image="false"
      :mention="false"
      :placeholder="{
        placeholder: uiText('fieldsTypeTextOrToSelectABlock'),
        showOnlyWhenEditable: true,
      }"
      class="rich-text-document rich-text-editor"
      :class="{ 'rich-text-document--read': !editable }"
      :data-quiet="quiet"
      :ui="{
        root: surface,
        base: quiet
          ? 'min-h-8 py-1.5 px-2.5 outline-none'
          : 'min-h-40 py-4 ps-10 pe-4 sm:ps-10 sm:pe-4 outline-none',
      }"
      :on-focus="() => (focused = true)"
      :on-blur="() => (focused = false)"
      @update:model-value="updateContent"
    >
      <UEditorToolbar
        v-if="editor && !readOnly"
        :editor="editor"
        :items="toolbar"
        :size="size ?? 'sm'"
      />
      <UEditorDragHandle
        v-if="editor && !disabled && !readOnly"
        :editor="editor"
        icon="i-tabler-grip-vertical"
        :aria-label="uiText('fieldsMoveBlock')"
      />
      <RecordLinkPicker
        v-if="editor && !disabled && !readOnly"
        @select="
          editor
            .chain()
            .focus()
            .insertContent({
              type: 'text',
              text: $event.label,
              marks: [
                {
                  type: 'link',
                  attrs: {
                    href: router.resolve(recordOpenRoute($event.objectKey, $event.id)).href,
                    target: '_self',
                    rel: 'noopener noreferrer',
                  },
                },
              ],
            })
            .run()
        "
      />
      <UEditorSuggestionMenu
        v-if="editor && !disabled && !readOnly"
        :editor="editor"
        :items="blocks.suggestions"
      />
    </UEditor>
  </div>
</template>
