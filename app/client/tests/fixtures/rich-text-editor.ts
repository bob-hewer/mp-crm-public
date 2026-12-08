import '../../src/styles/main.css';
import { createApp, defineComponent, h, onMounted, onBeforeUnmount, provide, ref } from 'vue';
import { createPinia } from 'pinia';
import { VueQueryPlugin } from '@tanstack/vue-query';
import { createMemoryHistory, createRouter } from 'vue-router';
import ui from '@nuxt/ui/vue-plugin';
import UApp from '@nuxt/ui/components/App.vue';
import { createRuntime } from '../../src/bootstrap/runtime';
import RichTextEditor from '@core/fields/views/RichTextEditor.vue';
import MarkdownEditor from '@core/fields/views/MarkdownEditor.vue';
import { initialAppearance } from '@core/preferences/contracts';
import RichTextValue from '@core/fields/views/RichTextValue.vue';
import FieldValue from '@core/fields/FieldValue.vue';
import { field } from '../unit/fixtures';
import type { Editor } from '@tiptap/core';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import { inlineDraftContext } from '@core/forms/inline-draft-context';
import type { RecordEnvelope } from '@core/records/contracts';
import { installDragFeedback } from '@core/ui/drag-feedback';

const paragraph = (text: string) => ({ type: 'paragraph', content: [{ type: 'text', text }] });
const initial = {
  type: 'doc',
  content: [
    paragraph('First block'),
    paragraph('Second block'),
    paragraph('Last block'),
    {
      type: 'taskList',
      content: ['First task', 'Second task'].map((text) => ({
        type: 'taskItem',
        attrs: { checked: false },
        content: [paragraph(text)],
      })),
    },
    { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Document heading' }] },
    { type: 'blockquote', content: [paragraph('Document quote')] },
    {
      type: 'codeBlock',
      attrs: { language: null },
      content: [{ type: 'text', text: 'const answer = 42;' }],
    },
  ],
};
const runtime = createRuntime();
const quiet = new URLSearchParams(window.location.search).has('quiet');
const markdown = new URLSearchParams(window.location.search).has('markdown');
const markdownFences = new URLSearchParams(window.location.search).has('fences');
const readOnlyControl = new URLSearchParams(window.location.search).has('readonly');
const validation = new URLSearchParams(window.location.search).has('validation');
const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: '/', component: { template: '<div />' } }],
});
const app = createApp(
  defineComponent({
    setup() {
      let disposeDragFeedback: (() => void) | undefined;
      onMounted(() => {
        disposeDragFeedback = installDragFeedback();
      });
      onBeforeUnmount(() => disposeDragFeedback?.());
      const input = ref(JSON.stringify(initial));
      const selection = ref(0);
      const rejectNextSave = ref(false);
      const saved = ref<RecordEnvelope>({
        objectKey: 'WorkItem',
        id: '12345678-1234-4234-8234-123456789abc',
        version: 1,
        values: { body: initial },
        createdAt: '',
        updatedAt: '',
        createdBy: null,
        updatedBy: null,
        deletedAt: null,
      });
      provide(inlineDraftContext, { change() {}, clear() {} });
      return () =>
        h(
          UApp,
          {},
          {
            default: () =>
              h('main', { class: 'mx-auto grid max-w-3xl gap-8 p-8' }, [
                h('section', { 'data-testid': 'editable' }, [
                  h(
                    'form',
                    {
                      class: 'inline-field-editor',
                      onSubmit: (event: Event) => event.preventDefault(),
                    },
                    [
                      h(
                        'div',
                        { class: 'inline-field-editor__row inline-field-editor__row--full' },
                        [
                          h('div', { class: 'record-control' }, [
                            h(RichTextEditor, {
                              field: field('body', 'rich_text'),
                              input: input.value,
                              quiet,
                              variant: quiet ? 'ghost' : 'outline',
                              onChange: (value) => {
                                input.value = String(value);
                              },
                              onSelectionUpdate: ({ editor }: { editor: Editor }) => {
                                selection.value = editor.state.selection.from;
                              },
                            }),
                          ]),
                        ],
                      ),
                    ],
                  ),
                ]),
                h('section', { 'data-testid': 'read', class: 'record-value' }, [
                  h(RichTextValue, { value: JSON.parse(input.value), text: '' }),
                ]),
                readOnlyControl
                  ? h('section', { 'data-testid': 'read-only-control' }, [
                      h(FieldValue, {
                        field: field('body', 'rich_text'),
                        value: initial,
                        control: true,
                        size: 'sm',
                      }),
                    ])
                  : null,
                h(
                  'pre',
                  { 'data-testid': 'json', class: 'min-w-0 overflow-auto text-xs' },
                  input.value,
                ),
                h('pre', { 'data-testid': 'selection' }, String(selection.value)),
                h('section', { 'data-testid': 'integration', class: 'min-w-0' }, [
                  validation
                    ? h(
                        'button',
                        { type: 'button', onClick: () => (rejectNextSave.value = true) },
                        'Reject rich text save',
                      )
                    : null,
                  h(InlineFieldEditor, {
                    field: field('body', 'rich_text'),
                    record: saved.value,
                    value: saved.value.values['body'],
                    objectKey: 'WorkItem',
                    modelRevision: 'model-revision',
                    automatic: true,
                    externalActions: true,
                    autosave: async (values) => {
                      if (rejectNextSave.value) {
                        rejectNextSave.value = false;
                        throw new Error('Rich text rejected');
                      }
                      saved.value = {
                        ...saved.value,
                        version: saved.value.version + 1,
                        values: { ...saved.value.values, ...values },
                      };
                      return saved.value;
                    },
                  }),
                  h('pre', { 'data-testid': 'saved-version' }, String(saved.value.version)),
                  h(
                    'pre',
                    { 'data-testid': 'saved-json', class: 'min-w-0 overflow-auto text-xs' },
                    JSON.stringify(saved.value.values['body']),
                  ),
                ]),
                markdown
                  ? h('section', { 'data-testid': 'markdown', class: 'min-w-0' }, [
                      markdownFences
                        ? h(
                            'button',
                            {
                              onClick: () =>
                                runtime.cache.setQueryData(['preferences'], {
                                  version: 1,
                                  values: { ...initialAppearance, language: 'en' },
                                }),
                            },
                            'English',
                          )
                        : null,
                      h(MarkdownEditor, {
                        field: field('body', 'rich_text'),
                        input: markdownFences
                          ? '```\nexample\n```\n\n```sh\ncommand\n```'
                          : 'Проверка описания задачи',
                        quiet: true,
                        label: 'Описание задачи',
                      }),
                    ])
                  : null,
              ]),
          },
        );
    },
  }),
);
app.use(createPinia());
app.use(VueQueryPlugin, { queryClient: runtime.cache });
app.use(router);
runtime.install(app);
app.use(ui);
app.mount('#rich-text-fixture');
