import { factoryLabels } from '@core/i18n/factory-labels';
// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { isRef, markRaw, ref } from 'vue';
import { Editor } from '@tiptap/core';
import { EditorView } from '@codemirror/view';
import { undo } from '@codemirror/commands';
import { CompletionContext } from '@codemirror/autocomplete';
import { createMemoryHistory, createRouter } from 'vue-router';
import { QueryClient, VueQueryPlugin } from '@tanstack/vue-query';
import UEditor from '@nuxt/ui/components/Editor.vue';
import UDropdownMenu from '@nuxt/ui/components/DropdownMenu.vue';
import RichTextEditor from '@core/fields/views/RichTextEditor.vue';
import RichTextValue from '@core/fields/views/RichTextValue.vue';
import TaskMarkdownEditor from '@core/fields/views/MarkdownEditor.vue';
import MarkdownEditor from '@core/fields/views/MarkdownSourceEditor.vue';
import { markdownSlashCommands } from '@core/fields/views/markdown-live-preview';
import InlineFieldEditor from '@core/records/views/InlineFieldEditor.vue';
import type { RecordValues } from '@core/records/contracts';
import { createRichTextBlocks } from '@/bootstrap/rich-text';
import { richTextBlocksPort } from '@core/fields/rich-text-blocks';
import { fieldsPort, metadataPort } from '@core/runtime/ports';
import { field, runtime } from './fixtures';
import expectedDocument from '../fixtures/rich-text-document.json';

vi.mock('@core/i18n/use-labels', () => ({
  useLabels: () => ({
    field: (_object: string, key: string) => key,
    t: (key: string) => key,
    locale: ref('en'),
    timeZone: ref('UTC'),
  }),
}));

let wrapper: VueWrapper | undefined;
let client: QueryClient | undefined;
let router: ReturnType<typeof createRouter>;
function editorGlobals(blocks = createRichTextBlocks()) {
  return { plugins: [router], provide: { [richTextBlocksPort as symbol]: blocks } };
}
function ignoreSynchronousSelectionChange(event: Event) {
  // Browsers queue this event. Happy DOM dispatches it synchronously inside CodeMirror's update.
  event.stopImmediatePropagation();
}
beforeEach(async () => {
  document.addEventListener('selectionchange', ignoreSynchronousSelectionChange, true);
  router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/', component: { template: '<div />' } }],
  });
  await router.push('/');
});
afterEach(() => {
  wrapper?.unmount();
  client?.clear();
  document.removeEventListener('selectionchange', ignoreSynchronousSelectionChange, true);
});

it('renders the supported document and registered task blocks without a TipTap editor', () => {
  wrapper = mount(RichTextValue, {
    props: { value: expectedDocument, text: '' },
    global: editorGlobals(),
  });
  expect(wrapper.findComponent(UEditor).exists()).toBe(false);
  expect(wrapper.findAll('h1,h2,h3,h4,h5,h6')).toHaveLength(6);
  expect(wrapper.get('strong').text()).toBe('Bold');
  expect(wrapper.get('ol').attributes('start')).toBe('2');
  expect(wrapper.findAll('ul[data-type="taskList"]')).toHaveLength(2);
  expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(2);
  expect(wrapper.get('a').attributes('href')).toContain('/records/Test/');
  expect(wrapper.get('pre code').text()).toBe('const answer = 42;');
});

it.each([false, true])(
  'keeps the quiet editor and toolbar mounted with disabled=%s',
  async (disabled) => {
    client = new QueryClient();
    wrapper = mount(RichTextEditor, {
      attachTo: document.body,
      props: {
        input: JSON.stringify(expectedDocument),
        field: field('body', 'rich_text'),
        dormant: true,
        quiet: true,
        disabled,
      },
      global: {
        plugins: [router, [VueQueryPlugin, { queryClient: client }]],
        provide: {
          [richTextBlocksPort as symbol]: createRichTextBlocks(),
          [metadataPort as symbol]: { catalogue: vi.fn() },
        },
        stubs: { UIcon: true },
      },
    });
    await flushPromises();
    expect(wrapper.findComponent(UEditor).exists()).toBe(true);
    expect(
      wrapper.find(`[aria-label="${factoryLabels.ru.common.taskMarkdownBold}"]`).exists(),
    ).toBe(true);
    await wrapper.get('[role="textbox"]').trigger('focusin');
    await flushPromises();
    expect(wrapper.findComponent(UEditor).exists()).toBe(true);
    if (disabled) {
      expect(wrapper.get('[role="textbox"]').attributes('contenteditable')).toBe('false');
      expect(wrapper.emitted('activate')).toBeUndefined();
    } else expect(wrapper.emitted('activate')).toHaveLength(1);
    expect(wrapper.emitted('change')).toBeUndefined();
  },
);

it('serializes all supported text blocks and marks through the actual Nuxt Editor', async () => {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  wrapper = mount(RichTextEditor, {
    attachTo: document.body,
    props: { input: '', field: field('body', 'rich_text'), objectKey: 'Test' },
    global: {
      plugins: [router, [VueQueryPlugin, { queryClient: client }]],
      provide: {
        [richTextBlocksPort as symbol]: createRichTextBlocks(),
        [metadataPort as symbol]: { catalogue: vi.fn() },
      },
      stubs: { UIcon: true },
    },
  });
  await flushPromises();
  const exposed = wrapper.findComponent(UEditor).vm.$.exposed?.['editor'];
  if (!isRef(exposed) || !(exposed.value instanceof Editor)) throw new Error('Missing Nuxt Editor');
  exposed.value.commands.setContent(
    '<h1>Heading</h1>' +
      [2, 3, 4, 5, 6].map((level) => `<h${level}>Heading ${level}</h${level}>`).join('') +
      '<p><strong>Bold</strong> <em>Italic</em> <u>Underline</u> <s>Strike</s> <code>Code</code> <a href="/records/Test/12345678-1234-4234-8234-123456789abc" target="_self" rel="noopener noreferrer">Record</a><br>Break</p>' +
      '<ul><li><p>Bullet</p></li></ul><ol start="2"><li><p>Number</p></li></ol>' +
      '<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><p>Task</p><ul data-type="taskList"><li data-type="taskItem" data-checked="false"><p>Nested task</p></li></ul></li></ul>' +
      '<blockquote><p>Quote</p></blockquote><pre><code class="language-javascript">const answer = 42;</code></pre><hr>',
  );
  await flushPromises();
  const value = wrapper.emitted('change')?.at(-1)?.[0];
  expect(typeof value).toBe('string');
  expect(JSON.parse(String(value))).toEqual(expectedDocument);
  expect(exposed.value.getJSON()).toEqual(expectedDocument);
  await wrapper.setProps({ input: String(value) });
  exposed.value.commands.setTextSelection(12);
  const emitted = wrapper.emitted('change')?.length;
  function reverseKeys(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(reverseKeys);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
      Object.entries(value)
        .reverse()
        .map(([key, child]) => [key, reverseKeys(child)]),
    );
  }
  await wrapper.setProps({ input: JSON.stringify(reverseKeys(expectedDocument)) });
  await flushPromises();
  expect(exposed.value.state.selection.from).toBe(12);
  expect(wrapper.emitted('change')?.length).toBe(emitted);
  expect(exposed.value.getJSON()).toEqual(expectedDocument);
});

it('preserves task Markdown from storage until the Nuxt editor actually changes it', async () => {
  const input = [
    '##  Existing heading',
    '',
    '==warning:Important== and `inline`',
    '',
    '- [x] checklist item',
    '',
    '> [!info]',
    '> Message',
    '',
    '~~~sh',
    'echo "example"',
    '~~~',
  ].join('\n');
  wrapper = mount(TaskMarkdownEditor, {
    attachTo: document.body,
    props: { input, field: field('descriptionMarkdown', 'long_text') },
    global: editorGlobals(),
  });
  await flushPromises();
  const exposed = wrapper.findComponent(UEditor).vm.$.exposed?.['editor'];
  if (!isRef(exposed) || !(exposed.value instanceof Editor)) throw new Error('Missing Nuxt Editor');
  const editor = exposed.value;
  expect(wrapper.get('h2').text()).toBe('Existing heading');
  expect(wrapper.get('mark[data-task-marker]').text()).toBe('Important');
  expect(wrapper.get('ul[data-type="taskList"] p').text()).toBe('checklist item');
  expect(wrapper.get('[data-task-callout]').attributes('data-callout-caption')).toBe(
    'fieldsInformation',
  );
  expect(wrapper.get('pre').attributes('data-code-caption')).toBe('taskMarkdownShell');
  expect(wrapper.emitted('change')).toBeUndefined();
  await wrapper.setProps({ visual: false });
  await flushPromises();
  const raw = EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element)!;
  expect(raw.state.doc.toString()).toBe(input);
  expect(wrapper.emitted('change')).toBeUndefined();
  await wrapper.setProps({ visual: true });
  editor.commands.insertContentAt(1, 'Updated ');
  expect(wrapper.emitted('change')?.at(-1)?.[0]).toContain('Updated Existing heading');
  expect(wrapper.emitted('change')?.at(-1)?.[0]).toContain('==warning:Important==');
  expect(wrapper.emitted('change')?.at(-1)?.[0]).toContain('> [!info]');
  expect(wrapper.emitted('change')?.at(-1)?.[0]).toContain('- [x] checklist item');
  await wrapper.setProps({ visual: false });
  const updatedSource = raw.state.doc.toString();
  expect(updatedSource).toContain('Updated Existing heading');
  raw.dispatch({
    changes: { from: 0, to: updatedSource.length, insert: '- [x] Changed in source' },
  });
  await wrapper.setProps({ visual: true, readOnly: true });
  expect(wrapper.get('ul[data-type="taskList"] p').text()).toBe('Changed in source');
  expect(wrapper.get('input[type="checkbox"]').attributes('disabled')).toBeDefined();
  expect(wrapper.get('.task-markdown-document').attributes('contenteditable')).toBe('false');
  expect(wrapper.find('[role="toolbar"]').exists()).toBe(false);
});

it('previews a Markdown heading, reveals its syntax at the caret and autosaves the source', async () => {
  const autosave = vi.fn(async (values: RecordValues) => ({
    id: 'task-1',
    objectKey: 'Task',
    version: 2,
    createdAt: '',
    updatedAt: '',
    deletedAt: null,
    createdBy: null,
    updatedBy: null,
    values,
  }));
  wrapper = mount(InlineFieldEditor, {
    attachTo: document.body,
    props: {
      value: null,
      field: field('descriptionMarkdown', 'long_text'),
      objectKey: 'Task',
      modelRevision: 'model',
      control: { component: markRaw(MarkdownEditor) },
      quiet: true,
      automatic: true,
      autosave,
    },
    global: {
      plugins: [router],
      provide: {
        [fieldsPort as symbol]: runtime,
        [richTextBlocksPort as symbol]: createRichTextBlocks(),
      },
    },
  });
  await flushPromises();
  const source = wrapper.get<HTMLElement>('.cm-editor');
  const view = EditorView.findFromDOM(source.element);
  if (!view) throw new Error('Missing Markdown editor');
  view.focus();
  view.dispatch({ changes: { from: 0, insert: '#' }, selection: { anchor: 1 } });
  expect(wrapper.find('.md-preview-heading-1').exists()).toBe(false);
  view.dispatch({ changes: { from: 1, insert: ' ' }, selection: { anchor: 2 } });
  expect(wrapper.find('.md-preview-heading-1').exists()).toBe(true);
  expect(source.text()).toContain('#');
  view.dispatch({ changes: { from: 2, insert: 'Заметки' }, selection: { anchor: 9 } });
  view.dispatch({ selection: { anchor: 4 } });
  expect(source.text()).toContain('# Заметки');
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  await flushPromises();
  expect(wrapper.get('.md-preview-heading-1').text()).toBe('Заметки');
  expect(source.text()).not.toContain('#');
  await vi.waitFor(() => expect(autosave).toHaveBeenCalledTimes(1), { timeout: 2000 });
  expect(autosave.mock.calls[0]?.[0]['descriptionMarkdown']).toBe('# Заметки');
  expect(wrapper.get('[role="status"]').classes()).toContain('absolute');
  expect(wrapper.get('[role="status"]').text()).toBe('saved');
  await vi.waitFor(() => expect(wrapper?.find('[role="status"]').exists()).toBe(false), {
    timeout: 2000,
  });
});

it('displays legacy blocks without saving on open and leaves a cleared description empty', async () => {
  wrapper = mount(MarkdownEditor, {
    attachTo: document.body,
    props: {
      input: '',
      field: field('descriptionMarkdown', 'long_text'),
      legacy: expectedDocument,
    },
    global: editorGlobals(),
  });
  await flushPromises();
  expect(wrapper.get('.md-preview-heading-1').text()).toBe('Heading');
  await wrapper.setProps({ visual: true });
  await flushPromises();
  expect(wrapper.get('.md-preview-heading-1').text()).toBe('Heading');
  expect(wrapper.get('.md-preview-strong').text()).toBe('Bold');
  expect(wrapper.findAll('input[type="checkbox"]')).toHaveLength(2);
  expect(wrapper.emitted('change')).toBeUndefined();
  await wrapper.setProps({ visual: false });
  const source = wrapper.get<HTMLElement>('.cm-editor');
  const view = EditorView.findFromDOM(source.element);
  if (!view) throw new Error('Missing Markdown editor');
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '' } });
  await wrapper.setProps({ legacy: undefined, input: '' });
  expect(wrapper.emitted('change')?.at(-1)).toEqual(['']);
  expect(wrapper.find('.md-preview-heading-1').exists()).toBe(false);
});

it('offers block commands on slash and inserts the selected Markdown syntax', async () => {
  const blocks = createRichTextBlocks();
  wrapper = mount(MarkdownEditor, {
    attachTo: document.body,
    props: { input: '/Заголовок 1', field: field('descriptionMarkdown', 'long_text') },
    global: editorGlobals(blocks),
  });
  const view = EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element);
  if (!view) throw new Error('Missing Markdown editor');
  const completion = await markdownSlashCommands(blocks.suggestions)(
    new CompletionContext(view.state, view.state.doc.length, false),
  );
  const choice = completion?.options.find((item) => item.label === 'Заголовок 1');
  if (!completion || !choice || typeof choice.apply !== 'function') {
    throw new Error('Missing heading slash command');
  }
  choice.apply(view, choice, completion.from, view.state.doc.length);
  expect(wrapper.emitted('change')?.at(-1)).toEqual(['# ']);
  view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '/' } });
  const menu = await markdownSlashCommands(blocks.suggestions)(
    new CompletionContext(view.state, 1, false),
  );
  expect(menu?.options.slice(-15).map((option) => option.label)).toEqual(
    ['Выноска', 'Блок', 'Маркер'].flatMap((kind) => [
      kind,
      ...['Успех', 'Информация', 'Внимание', 'Опасность'].map((tone) => `${kind} (${tone})`),
    ]),
  );
});

it('uses the same editor, selection and undo history when formatting through the floating toolbar', async () => {
  wrapper = mount(MarkdownEditor, {
    attachTo: document.body,
    props: { input: 'Notes', field: field('descriptionMarkdown', 'long_text') },
    global: editorGlobals(),
  });
  const view = EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element);
  if (!view) throw new Error('Missing Markdown editor');
  await wrapper.setProps({ visual: true });
  expect(wrapper?.find('[role="toolbar"]').exists()).toBe(true);
  view.dispatch({ selection: { anchor: 0, head: 5 } });
  await flushPromises();
  await wrapper.get('[aria-label="taskMarkdownBold"]').trigger('click');
  await expect.poll(() => wrapper!.emitted('change')).toEqual([['**Notes**']]);
  expect(wrapper.get('.md-preview-strong').text()).toBe('Notes');
  expect(wrapper.get('.cm-content').text()).toBe('Notes');
  await wrapper.setProps({ visual: false });
  expect(EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element)).toBe(view);
  expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
    'Notes',
  );
  expect(wrapper.get('.cm-content').text()).toBe('**Notes**');
  expect(undo(view)).toBe(true);
  expect(view.state.doc.toString()).toBe('Notes');
});

it('tracks heading selections and restores editor focus after the menu closes', async () => {
  wrapper = mount(MarkdownEditor, {
    attachTo: document.body,
    props: {
      visual: true,
      input: 'First\nSecond',
      field: field('descriptionMarkdown', 'long_text'),
    },
    global: editorGlobals(),
  });
  const view = EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element)!;
  const button = wrapper.get<HTMLButtonElement>('[aria-label="taskMarkdownHeading"]');
  const menu = wrapper
    .findAllComponents(UDropdownMenu)
    .find(
      (item) =>
        item.element.contains(button.element) ||
        item.find('[aria-label="taskMarkdownHeading"]').exists(),
    )!;
  const selectHeading = () => {
    const { items } = menu.props() as { items: { onSelect: () => void }[] };
    items[0]!.onSelect();
  };
  view.dispatch({ selection: { anchor: 2 } });
  selectHeading();
  const { content } = menu.props() as { content: { onCloseAutoFocus: (event: Event) => void } };
  button.element.focus();
  content.onCloseAutoFocus(new Event('closeAutoFocus', { cancelable: true }));
  expect(view.hasFocus).toBe(true);
  expect(view.state.selection.main.head).toBe(4);
  await flushPromises();
  expect(button.attributes('aria-pressed')).toBe('true');
  view.dispatch({ selection: { anchor: 2, head: view.state.doc.length } });
  await flushPromises();
  expect(button.attributes('aria-pressed')).toBe('false');
  selectHeading();
  await flushPromises();
  expect(button.attributes('aria-pressed')).toBe('true');
  selectHeading();
  expect(view.state.doc.toString()).toBe('First\nSecond');
});

it('places a pointer caret after the invisible prefix of an empty visual heading', async () => {
  wrapper = mount(MarkdownEditor, {
    props: { visual: true, input: 'Notes\n### ', field: field('descriptionMarkdown', 'long_text') },
    global: editorGlobals(),
  });
  const view = EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element)!;
  view.focus();
  const line = view.state.doc.line(2);
  for (const anchor of [line.from, line.from + 1, line.to]) {
    view.dispatch({ selection: { anchor }, userEvent: 'select.pointer' });
    expect(view.state.selection.main.head).toBe(line.to);
  }
  expect(wrapper.find('.cm-cursorLayer').exists()).toBe(true);
  view.dispatch(view.state.replaceSelection('Title'));
  expect(view.state.doc.line(2).text).toBe('### Title');
  view.dispatch({ selection: { anchor: line.from }, userEvent: 'select.pointer' });
  view.dispatch(view.state.replaceSelection('New '));
  expect(view.state.doc.line(2).text).toBe('### New Title');
});

it('protects code and callout headers while allowing emphasis within a heading', async () => {
  const input = ['# Heading', '```bash', 'echo ok', '```', '', '> [!info]', '> Message'].join('\n');
  wrapper = mount(MarkdownEditor, {
    props: { visual: true, input, field: field('descriptionMarkdown', 'long_text') },
    global: editorGlobals(),
  });
  const view = EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element)!;
  const italic = wrapper.get('[aria-label="taskMarkdownItalic"]');
  const heading = wrapper.get('[aria-label="taskMarkdownHeading"]');
  for (const word of ['bash', 'echo', 'info']) {
    const anchor = input.indexOf(word);
    view.dispatch({ selection: { anchor, head: anchor + word.length } });
    await flushPromises();
    expect(heading.attributes('disabled')).toBeDefined();
    expect(italic.attributes('disabled')).toBeDefined();
  }
  view.dispatch({ selection: { anchor: 2, head: 5 } });
  await flushPromises();
  await italic.trigger('click');
  expect(view.state.doc.line(1).text).toBe('# *Hea*ding');
});

it('renders highlights, inline code and fenced code as distinct formats', async () => {
  wrapper = mount(MarkdownEditor, {
    props: {
      input: '==Important== and `inline`\n\n~~~\n==literal==\n~~~',
      field: field('descriptionMarkdown', 'long_text'),
    },
    global: editorGlobals(),
  });
  await flushPromises();
  expect(wrapper.get('.md-preview-highlight').text()).toBe('Important');
  expect(wrapper.get('.md-preview-code').text()).toBe('inline');
  expect(wrapper.findAll('.md-preview-code-line').map((line) => line.text())).toContain(
    '==literal==',
  );
});

it('pairs a typed fence, keeps its language header and wraps selected text', async () => {
  wrapper = mount(MarkdownEditor, {
    props: { input: '', field: field('descriptionMarkdown', 'long_text') },
    global: editorGlobals(),
  });
  const view = EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element)!;
  function type(text: string) {
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      });
    if (
      !view.state
        .facet(EditorView.inputHandler)
        .some((handler) => handler(view, from, to, text, insert))
    )
      view.dispatch(insert());
  }
  for (const char of '``` js') type(char);
  expect(view.state.doc.toString()).toBe('``` js\n\n```');
  await wrapper.get('.cm-content').trigger('keydown', { key: 'Enter' });
  expect(view.state.selection.main.head).toBe(7);
  type('x');
  expect(wrapper.get('.md-code-header').text()).toBe('JavaScript');
  expect(wrapper.findAll('.cm-line')).toHaveLength(2);
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: 'abc' },
    selection: { anchor: 0, head: 3 },
  });
  type('*');
  type('*');
  type('(');
  expect(view.state.doc.toString()).toBe('**(abc)**');
  for (const expected of ['**abc**', '*abc*', 'abc']) {
    await wrapper.get('.cm-content').trigger('keydown', { key: 'Backspace' });
    expect(view.state.doc.toString()).toBe(expected);
    expect(view.state.sliceDoc(view.state.selection.main.from, view.state.selection.main.to)).toBe(
      'abc',
    );
  }
  view.dispatch({
    changes: { from: 0, to: view.state.doc.length, insert: '' },
    selection: { anchor: 0 },
  });
  type('*');
  type('*');
  expect(view.state.doc.toString()).toBe('****');
  for (const expected of ['**', '']) {
    await wrapper.get('.cm-content').trigger('keydown', { key: 'Backspace' });
    expect(view.state.doc.toString()).toBe(expected);
  }
});

it('renders palette blocks, callouts and inline marker colours from the document', async () => {
  wrapper = mount(MarkdownEditor, {
    props: {
      input: '> [!block-info]\n> Blue\n\n> [!warning]\n> Notice\n\n==success:Done==',
      field: field('descriptionMarkdown', 'long_text'),
    },
    global: editorGlobals(),
  });
  await flushPromises();
  expect(wrapper.findAll('.md-block.md-info')).toHaveLength(2);
  expect(wrapper.findAll('.md-callout.md-warning')).toHaveLength(2);
  expect(wrapper.get('.md-tint.md-success').text()).toBe('Done');
});

it('formats future visual input without saving empty delimiters and treats typed markers as text', async () => {
  wrapper = mount(MarkdownEditor, {
    props: { input: '', visual: true, field: field('descriptionMarkdown', 'long_text') },
    global: editorGlobals(),
  });
  const view = EditorView.findFromDOM(wrapper.get<HTMLElement>('.cm-editor').element)!;
  await wrapper.get('[aria-label="taskMarkdownBold"]').trigger('click');
  expect(wrapper.emitted('change')).toBeUndefined();
  const type = (text: string) => {
    const { from, to } = view.state.selection.main;
    const insert = () =>
      view.state.update({
        changes: { from, to, insert: text },
        selection: { anchor: from + text.length },
      });
    if (
      !view.state
        .facet(EditorView.inputHandler)
        .some((handler) => handler(view, from, to, text, insert))
    )
      view.dispatch(insert());
  };
  type('Текст');
  expect(view.state.doc.toString()).toBe('**Текст**');
  expect(wrapper.get('.cm-content').text()).toBe('Текст');
  view.dispatch({ selection: { anchor: view.state.doc.length } });
  type('*');
  expect(view.state.doc.toString()).toBe('**Текст**\\*');
  expect(wrapper.get('.cm-content').text()).toBe('Текст*');
});
