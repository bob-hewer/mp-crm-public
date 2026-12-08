import { Extension, Mark, Node, type AnyExtension, type JSONContent } from '@tiptap/core';
import { MarkdownManager } from '@tiptap/markdown';
import { Plugin } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import StarterKit from '@tiptap/starter-kit';

const calloutHeading = /^>[ \t]*\[!(block-)?(note|info|warning|success|danger)\][ \t]*/i;
const quotedBlock = /^(?:>[^\r\n]*(?:\r?\n|$))+/;
const marker = /^==(?:(info|warning|success|danger):)?([^\n]+?)==/;
export const markdownTones = ['note', 'info', 'warning', 'success', 'danger'] as const;
export type MarkdownTone = (typeof markdownTones)[number];
function retainLegacyMentions(node: JSONContent): JSONContent {
  if (node.type === 'mention') {
    const { label, id, mentionSuggestionChar } = node.attrs ?? {};
    const name = typeof label === 'string' ? label : typeof id === 'string' ? id : '';
    const prefix = typeof mentionSuggestionChar === 'string' ? mentionSuggestionChar : '@';
    return { type: 'text', text: prefix + name };
  }
  return node.content ? { ...node, content: node.content.map(retainLegacyMentions) } : node;
}

export function legacyTaskMarkdown(extensions: AnyExtension[]) {
  let markdown: MarkdownManager | undefined;
  return (input: string, legacy: unknown) => {
    if (
      input ||
      typeof legacy !== 'object' ||
      legacy === null ||
      !('type' in legacy) ||
      legacy.type !== 'doc'
    )
      return input;
    markdown ??= new MarkdownManager({ extensions: [StarterKit, ...extensions] });
    return markdown.serialize(retainLegacyMentions(legacy as JSONContent));
  };
}

export function markdownToneLabel(t: (key: string) => string, tone: MarkdownTone) {
  const keys = {
    note: 'fieldsNote',
    info: 'fieldsInformation',
    warning: 'fieldsWarning',
    success: 'fieldsSuccess',
    danger: 'fieldsDanger',
  };
  return t(keys[tone] ?? keys.note);
}

const languages: Record<string, string> = {
  js: 'JavaScript',
  jsx: 'JSX',
  javascript: 'JavaScript',
  ts: 'TypeScript',
  typescript: 'TypeScript',
  tsx: 'TSX',
  cs: 'C#',
  csharp: 'C#',
  py: 'Python',
  python: 'Python',
  ps: 'PowerShell',
  ps1: 'PowerShell',
  powershell: 'PowerShell',
  cpp: 'C++',
  'c++': 'C++',
  c: 'C',
  java: 'Java',
  rb: 'Ruby',
  rs: 'Rust',
  bash: 'Bash',
  html: 'HTML',
  css: 'CSS',
  sql: 'SQL',
  json: 'JSON',
  yaml: 'YAML',
  yml: 'YAML',
};

export function markdownCodeCaption(info: string, labels: { shell: string; code: string }) {
  const language = info.toLowerCase();
  if (language === 'sh') return labels.shell;
  return (Object.hasOwn(languages, language) ? languages[language] : info) || labels.code;
}

export const TaskMarkdownHighlight = Mark.create({
  name: 'taskMarkdownHighlight',
  addAttributes: () => ({ tone: { default: 'note' } }),
  parseHTML: () => [{ tag: 'mark[data-task-marker]' }],
  renderHTML: ({ mark }) => [
    'mark',
    {
      'data-task-marker': '',
      tone: mark.attrs['tone'],
      class: `task-markdown-marker md-${mark.attrs['tone']}`,
    },
    0,
  ],
  markdownTokenizer: {
    name: 'taskMarkdownHighlight',
    level: 'inline',
    start: (source) => source.indexOf('=='),
    tokenize(source, _, lexer) {
      const match = marker.exec(source);
      if (!match) return;
      return {
        type: 'taskMarkdownHighlight',
        raw: match[0],
        tone: match[1] ?? 'note',
        tokens: lexer.inlineTokens(match[2]!),
      };
    },
  },
  parseMarkdown: (token, helpers) =>
    helpers.applyMark('taskMarkdownHighlight', helpers.parseInline(token.tokens ?? []), {
      tone: token.tone,
    }),
  renderMarkdown: (node, helpers) =>
    `==${node.attrs?.tone === 'note' ? '' : `${node.attrs?.tone}:`}${helpers.renderChildren(node)}==`,
});

export const TaskMarkdownCallout = Node.create({
  name: 'taskMarkdownCallout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes: () => ({ tone: { default: 'note' }, panel: { default: false } }),
  parseHTML: () => [{ tag: 'div[data-task-callout]' }],
  renderHTML: ({ node }) => [
    'div',
    {
      'data-task-callout': '',
      tone: node.attrs['tone'],
      panel: node.attrs['panel'],
      class: `task-markdown-callout md-${node.attrs['tone']}${node.attrs['panel'] ? ' md-block' : ' md-callout'}`,
    },
    0,
  ],
  markdownTokenizer: {
    name: 'taskMarkdownCallout',
    level: 'block',
    start: (source) => {
      const start = /^>[ \t]*\[!(?:block-)?(?:note|info|warning|success|danger)\]/im.exec(source);
      return start?.index ?? -1;
    },
    tokenize(source, _, lexer) {
      const heading = calloutHeading.exec(source);
      const block = quotedBlock.exec(source);
      if (!heading || !block) return;
      const body = block[0]
        .slice(heading[0].length)
        .replace(/^\r?\n/, '')
        .replace(/^>[ \t]?/gm, '');
      return {
        type: 'taskMarkdownCallout',
        raw: block[0],
        tone: heading[2]!.toLowerCase(),
        panel: Boolean(heading[1]),
        tokens: lexer.blockTokens(body),
      };
    },
  },
  parseMarkdown: (token, helpers) => {
    const children = helpers.parseChildren(token.tokens ?? []);
    return helpers.createNode(
      'taskMarkdownCallout',
      { tone: token.tone, panel: token.panel },
      children.length ? children : [helpers.createNode('paragraph')],
    );
  },
  renderMarkdown(node, helpers) {
    const body = helpers.renderChildren(node.content ?? [], '\n\n');
    return helpers.wrapInBlock(
      '> ',
      `[!${node.attrs?.panel ? 'block-' : ''}${node.attrs?.tone}]\n${body}`,
    );
  },
});

export function taskMarkdownCaptions(t: (key: string) => string) {
  return Extension.create({
    name: 'taskMarkdownCaptions',
    addProseMirrorPlugins() {
      return [
        new Plugin({
          props: {
            decorations(state) {
              const decorations: Decoration[] = [];
              state.doc.descendants((node, at) => {
                if (node.type.name === 'codeBlock') {
                  const label = markdownCodeCaption(String(node.attrs['language'] ?? ''), {
                    shell: t('taskMarkdownShell'),
                    code: t('taskMarkdownCode'),
                  });
                  decorations.push(
                    Decoration.node(at, at + node.nodeSize, {
                      'data-code-caption': label,
                    }),
                  );
                } else if (node.type.name === 'taskMarkdownCallout') {
                  decorations.push(
                    Decoration.node(at, at + node.nodeSize, {
                      'data-callout-caption': markdownToneLabel(
                        t,
                        node.attrs['tone'] as MarkdownTone,
                      ),
                    }),
                  );
                }
              });
              return DecorationSet.create(state.doc, decorations);
            },
          },
        }),
      ];
    },
  });
}
