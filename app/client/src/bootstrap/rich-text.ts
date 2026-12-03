import { translateUi } from '@core/i18n/ui-text';
import { h, markRaw } from 'vue';
import { TaskList, TaskItem } from '@tiptap/extension-list';
import type { RichTextBlocks } from '@core/fields/rich-text-blocks';

export function createRichTextBlocks(): RichTextBlocks {
  return {
    extensions: [markRaw(TaskList), markRaw(TaskItem.configure({ nested: true }))],
    readNodes: {
      taskList: (_node, children) => h('ul', { 'data-type': 'taskList' }, children),
      taskItem: (node, children) =>
        h('li', { 'data-type': 'taskItem', 'data-checked': node.attrs?.['checked'] === true }, [
          h('label', {}, [
            h('input', {
              type: 'checkbox',
              checked: node.attrs?.['checked'] === true,
              disabled: true,
              tabindex: -1,
            }),
          ]),
          h('div', {}, children),
        ]),
    },
    suggestions: [
      {
        kind: 'paragraph',
        get label() {
          return translateUi('richTextText');
        },
        icon: 'i-tabler-letter-t',
      },
      {
        kind: 'heading',
        level: 1,
        get label() {
          return translateUi('richTextHeading1');
        },
        icon: 'i-tabler-h-1',
      },
      {
        kind: 'heading',
        level: 2,
        get label() {
          return translateUi('richTextHeading2');
        },
        icon: 'i-tabler-h-2',
      },
      {
        kind: 'heading',
        level: 3,
        get label() {
          return translateUi('richTextHeading3');
        },
        icon: 'i-tabler-h-3',
      },
      {
        kind: 'heading',
        level: 4,
        get label() {
          return translateUi('richTextHeading4');
        },
        icon: 'i-tabler-h-4',
      },
      {
        kind: 'heading',
        level: 5,
        get label() {
          return translateUi('richTextHeading5');
        },
        icon: 'i-tabler-h-5',
      },
      {
        kind: 'heading',
        level: 6,
        get label() {
          return translateUi('richTextHeading6');
        },
        icon: 'i-tabler-h-6',
      },
      {
        kind: 'bulletList',
        get label() {
          return translateUi('list');
        },
        icon: 'i-tabler-list',
      },
      {
        kind: 'orderedList',
        get label() {
          return translateUi('taskMarkdownNumberedList');
        },
        icon: 'i-tabler-list-numbers',
      },
      {
        kind: 'taskList',
        get label() {
          return translateUi('taskMarkdownChecklist');
        },
        icon: 'i-tabler-list-check',
      },
      {
        kind: 'blockquote',
        get label() {
          return translateUi('taskMarkdownQuote');
        },
        icon: 'i-tabler-blockquote',
      },
      {
        kind: 'codeBlock',
        get label() {
          return translateUi('taskMarkdownCode');
        },
        icon: 'i-tabler-code',
      },
      {
        kind: 'horizontalRule',
        get label() {
          return translateUi('richTextDivider');
        },
        icon: 'i-tabler-separator',
      },
    ],
  };
}
