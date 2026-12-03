import { translateUi } from '@core/i18n/ui-text';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import type { CompletionContext, CompletionSource } from '@codemirror/autocomplete';
import { syntaxTree } from '@codemirror/language';
import { Facet, EditorSelection, StateField, StateEffect } from '@codemirror/state';
import type { EditorState, Range } from '@codemirror/state';
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from '@codemirror/view';
import type { EditorSuggestionMenuItem } from '@nuxt/ui';

const highlightDelimiter = { resolve: 'Highlight', mark: 'HighlightMark' };
export const taskMarkdownLanguage = markdown({
  base: markdownLanguage,
  extensions: [
    {
      defineNodes: ['Highlight', 'HighlightMark'],
      parseInline: [
        {
          name: 'Highlight',
          parse(context, next, position) {
            if (next !== 61 || context.char(position + 1) !== 61) return -1;
            return context.addDelimiter(
              highlightDelimiter,
              position,
              position + 2,
              !!context.slice(position + 2, position + 3).trim(),
              !!context.slice(position - 1, position).trim(),
            );
          },
        },
      ],
    },
  ],
});
const styles: Record<string, string> = {
  SetextHeading1: 'heading-1',
  SetextHeading2: 'heading-2',
  StrongEmphasis: 'strong',
  Emphasis: 'emphasis',
  Highlight: 'highlight',
  Strikethrough: 'strike',
  InlineCode: 'code',
  CodeText: 'block-code',
  Blockquote: 'quote',
  Link: 'link',
};

const delimiters = new Set([
  'HeaderMark',
  'EmphasisMark',
  'HighlightMark',
  'StrikethroughMark',
  'CodeMark',
  'CodeInfo',
  'QuoteMark',
  'LinkMark',
  'LinkTitle',
  'URL',
  'LinkLabel',
]);

export const visualMarkdown = Facet.define<boolean, boolean>({
  combine: (values) => values[0] ?? false,
});

export function markdownPreviewLabels(t: (key: string) => string) {
  return {
    code: t('taskMarkdownCode'),
    shell: t('taskMarkdownShell'),
    shades: {
      note: t('fieldsNote'),
      info: t('fieldsInformation'),
      warning: t('fieldsWarning'),
      success: t('fieldsSuccess'),
      danger: t('fieldsDanger'),
    },
  };
}
type PreviewLabels = ReturnType<typeof markdownPreviewLabels>;
export const markdownLabels = Facet.define<PreviewLabels, PreviewLabels>({
  combine: (values) => values[0] ?? markdownPreviewLabels(translateUi),
});

class MarkdownMarker extends WidgetType {
  constructor(readonly kind: 'bullet' | 'checked' | 'unchecked' | 'separator') {
    super();
  }

  eq(other: MarkdownMarker) {
    return this.kind === other.kind;
  }

  toDOM(view: EditorView) {
    const document = view.dom.ownerDocument;
    if (this.kind === 'checked' || this.kind === 'unchecked') {
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.checked = this.kind === 'checked';
      checkbox.disabled = true;
      checkbox.className = 'md-preview-checkbox';
      return checkbox;
    }
    const marker = document.createElement('span');
    marker.className = `md-preview-${this.kind}`;
    if (this.kind === 'bullet') marker.textContent = '•';
    if (this.kind === 'separator') marker.setAttribute('role', 'separator');
    return marker;
  }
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

class CodeHeader extends WidgetType {
  constructor(readonly label: string) {
    super();
  }
  eq(other: CodeHeader) {
    return other.label === this.label;
  }
  toDOM(view: EditorView) {
    const header = view.dom.ownerDocument.createElement('span');
    header.className = 'md-code-header';
    header.textContent = this.label;
    return header;
  }
}

const focusChanged = StateEffect.define<boolean>();
const editorFocused = StateField.define<boolean>({
  create: () => false,
  update(value, transaction) {
    for (const effect of transaction.effects) if (effect.is(focusChanged)) return effect.value;
    return value;
  },
});

export function enterFenceBody(view: EditorView) {
  const { state } = view;
  const { head, empty } = state.selection.main;
  const line = state.doc.lineAt(head);
  if (!empty || head !== line.to || line.number + 2 > state.doc.lines) return false;
  const fence = /^ {0,3}(`{3,}|~{3,})/.exec(line.text)?.[1];
  const body = state.doc.line(line.number + 1);
  if (!fence || body.length || state.doc.line(line.number + 2).text.trim() !== fence) return false;
  view.dispatch({ selection: { anchor: body.from }, scrollIntoView: true });
  return true;
}

const fenceLayout = EditorView.decorations.compute(
  ['doc', 'selection', visualMarkdown, editorFocused, markdownLabels],
  (state) => {
    const ranges: Range<Decoration>[] = [];
    const labels = state.facet(markdownLabels);
    const active = (pos: number) =>
      state.field(editorFocused) &&
      !state.facet(visualMarkdown) &&
      state.selection.ranges.some(
        (r) => state.doc.lineAt(r.head).number === state.doc.lineAt(pos).number,
      );
    syntaxTree(state).iterate({
      enter({ name, node }) {
        if (name !== 'FencedCode') return;
        const [open, close] = node.getChildren('CodeMark');
        if (!open) return;
        const line = state.doc.lineAt(open.from);
        if (!active(open.from)) {
          const info = state.sliceDoc(open.to, line.to).trim();
          const language = info.toLowerCase();
          const label =
            language === 'sh'
              ? labels.shell
              : Object.hasOwn(languages, language)
                ? languages[language]
                : info;
          ranges.push(
            Decoration.replace({ widget: new CodeHeader(label || labels.code) }).range(
              open.from,
              line.to,
            ),
          );
        }
        if (close && !active(close.from)) {
          const end = state.doc.lineAt(close.from);
          ranges.push(Decoration.replace({}).range(end.from - 1, end.to));
        }
      },
    });
    return Decoration.set(ranges, true);
  },
);

const closing: Readonly<Record<string, string>> = {
  '*': '*',
  _: '_',
  '~': '~',
  '=': '=',
  '`': '`',
  '(': ')',
  '[': ']',
  '{': '}',
  '"': '"',
  "'": "'",
};
type TypedPair = { open: number; close: number };
const typedPairs = StateField.define<TypedPair[]>({
  create: () => [],
  update(pairs, tr) {
    if (!tr.docChanged) return pairs;
    const next = pairs
      .map((p) => ({ open: tr.changes.mapPos(p.open, 1), close: tr.changes.mapPos(p.close, 1) }))
      .filter(
        (p) =>
          p.open < p.close &&
          closing[tr.newDoc.sliceString(p.open, p.open + 1)] ===
            tr.newDoc.sliceString(p.close, p.close + 1),
      );
    if (tr.isUserEvent('input.type')) {
      const before = tr.startState.selection.main;
      const after = tr.newSelection.main;
      const open = after.from - 1,
        close = after.to;
      if (
        open === before.from &&
        close === before.to + 1 &&
        tr.newDoc.length === tr.startState.doc.length + 2 &&
        closing[tr.newDoc.sliceString(open, open + 1)] === tr.newDoc.sliceString(close, close + 1)
      )
        next.push({ open, close });
    }
    return next;
  },
});

function parsedPair(state: EditorState, open: number): TypedPair | undefined {
  if (open < 0 || open >= state.doc.length) return;
  let node = syntaxTree(state).resolveInner(open, 1);
  while (node.parent) {
    const first = node.firstChild;
    const last = node.lastChild;
    if (
      first &&
      last &&
      first.to <= last.from &&
      first.from <= open &&
      open < first.to &&
      ['EmphasisMark', 'HighlightMark', 'StrikethroughMark', 'CodeMark'].includes(first.name) &&
      first.name === last.name &&
      state.sliceDoc(first.from, first.to) === state.sliceDoc(last.from, last.to)
    ) {
      return { open, close: last.to - 1 - (open - first.from) };
    }
    node = node.parent;
  }
}
export function deletePair(view: EditorView, forward = false) {
  if (view.state.readOnly) return false;
  const range = view.state.selection.main;
  const pair = view.state
    .field(typedPairs)
    .find(
      (p) =>
        (p.open === range.from && (range.to === p.open + 1 || (forward && range.empty))) ||
        (!forward && p.open + 1 === range.from && (range.empty || p.close === range.to)),
    );
  const parsed =
    pair ??
    parsedPair(
      view.state,
      forward || (range.to === range.from + 1 && !range.empty) ? range.from : range.from - 1,
    );
  if (
    !parsed ||
    (!range.empty &&
      range.to !== parsed.close &&
      !(range.from === parsed.open && range.to === parsed.open + 1))
  )
    return false;
  view.dispatch({
    changes: [
      { from: parsed.open, to: parsed.open + 1 },
      { from: parsed.close, to: parsed.close + 1 },
    ],
    selection:
      range.from === parsed.open
        ? EditorSelection.cursor(parsed.open)
        : EditorSelection.range(range.anchor - 1, range.head - 1),
    userEvent: forward ? 'delete.forward' : 'delete.backward',
  });
  return true;
}
export const markdownPairs = EditorView.inputHandler.of((view, from, to, text) => {
  if (!['*', '_', '~', '=', '`'].includes(text) || view.composing) return false;
  const { state } = view;
  if (state.readOnly) return false;
  const line = state.doc.lineAt(from);
  for (let node = syntaxTree(state).resolveInner(from, -1); ;) {
    if (node.name === 'FencedCode' || node.name === 'CodeBlock') return false;
    if (!node.parent) break;
    node = node.parent;
  }
  const before = state.sliceDoc(line.from, from);
  const after = state.sliceDoc(to, line.to);
  if (from === to && text === '`' && /^ {0,3}``$/.test(before) && !after.trim()) {
    view.dispatch({
      changes: { from, insert: '`\n\n' + before + '`' },
      selection: { anchor: from + 1 },
      userEvent: 'input.type',
    });
    return true;
  }
  if (from === to && after.startsWith(text) && (text === '`' || !before.endsWith(text))) {
    view.dispatch({ selection: { anchor: from + 1 } });
    return true;
  }
  if (from === to && /\S$/.test(before) && !before.endsWith(text)) return false;
  const range = state.selection.main;
  const selected = state.sliceDoc(from, to);
  view.dispatch({
    changes: { from, to, insert: text + selected + text },
    selection: EditorSelection.range(range.anchor + 1, range.head + 1),
    userEvent: 'input.type',
  });
  return true;
});
function markdownDecorations(state: EditorState, focused: boolean) {
  const marks: Range<Decoration>[] = [];
  const hidden: Range<Decoration>[] = [];
  const visual = state.facet(visualMarkdown);
  const selection = focused && !visual ? state.selection.ranges : [];
  const followsSpace = (pos: number) => /[ \t]/u.test(state.sliceDoc(pos, pos + 1));
  syntaxTree(state).iterate({
    enter({ name, from, to, node }) {
      if (from === to) return;
      if (name === 'ListItem') {
        let depth = 0;
        for (let part = node.parent; part; part = part.parent) {
          if (part.name === 'BulletList' || part.name === 'OrderedList') depth++;
        }
        marks.push(
          Decoration.line({
            class: 'md-list-item',
            attributes: { style: `--md-list-depth: ${depth}` },
          }).range(state.doc.lineAt(from).from),
        );
      }
      if (
        name === 'Paragraph' &&
        node.parent?.name === 'Document' &&
        from > 0 &&
        state.doc.lineAt(from).number === state.doc.lineAt(from - 1).number + 1 &&
        state.doc.lineAt(from - 1).text.trim()
      ) {
        marks.push(Decoration.line({ class: 'md-block-start' }).range(state.doc.lineAt(from).from));
      }
      if (name.startsWith('ATXHeading')) {
        const opening = node.getChild('HeaderMark');
        if (opening && followsSpace(opening.to)) {
          const heading = name.slice(-1);
          marks.push(
            Decoration.line({ class: `md-preview-heading-${heading}` }).range(
              state.doc.lineAt(from).from,
            ),
          );
        }
      }
      if (name === 'FencedCode' || name === 'CodeBlock') {
        const last = state.doc.lineAt(to).number;
        for (let n = state.doc.lineAt(from).number; n <= last; n++)
          marks.push(
            Decoration.line({ class: 'md-preview-code-line' }).range(state.doc.line(n).from),
          );
      }
      if (name === 'Blockquote') {
        const first = state.doc.lineAt(from);
        const match = /^>\s*\[!(block-)?(note|info|warning|success|danger)\]/i.exec(first.text);
        if (match) {
          const shades = state.facet(markdownLabels).shades;
          const shade = match[2]!.toLowerCase() as keyof typeof shades;
          for (let n = first.number; n <= state.doc.lineAt(to).number; n++) {
            marks.push(
              Decoration.line({
                class: 'md-tint md-' + shade + (match[1] ? ' md-block' : ' md-callout'),
              }).range(state.doc.line(n).from),
            );
          }
          if (!selection.some((r) => r.from <= first.to && r.to >= first.from)) {
            const start = first.text.indexOf('[!');
            hidden.push(
              Decoration.replace({
                widget: new CodeHeader(match[1] ? shades[shade] : '◆ ' + shades[shade]),
              }).range(first.from + start, first.from + match[0].length),
            );
          }
        }
      }
      if (name === 'Highlight') {
        const match = /^(info|warning|success|danger):/.exec(state.sliceDoc(from + 2, to - 2));
        if (match) {
          marks.push(Decoration.mark({ class: 'md-tint md-' + match[1] }).range(from, to));
          if (!selection.some((r) => r.from <= to && r.to >= from))
            hidden.push(Decoration.replace({}).range(from + 2, from + 2 + match[0].length));
        }
      }
      if (visual && name === 'Escape') hidden.push(Decoration.replace({}).range(from, from + 1));
      const style = styles[name];
      if (
        style &&
        !(
          name === 'Highlight' &&
          /^(info|warning|success|danger):/.test(state.sliceDoc(from + 2, to - 2))
        )
      )
        marks.push(Decoration.mark({ class: `md-preview-${style}` }).range(from, to));

      const parent = node.parent;
      if (!parent || (parent.name === 'FencedCode' && (name === 'CodeMark' || name === 'CodeInfo')))
        return;
      const taskMarker = name === 'TaskMarker';
      const bullet = name === 'ListMark' && parent.parent?.name === 'BulletList';
      const numbered = name === 'ListMark' && parent.parent?.name === 'OrderedList';
      const separator = name === 'HorizontalRule';
      if (!taskMarker && !bullet && !numbered && !separator && !delimiters.has(name)) return;
      if (name === 'URL' && parent.name !== 'Link' && parent.name !== 'Image') return;
      if (name === 'LinkLabel' && !['Link', 'Image'].includes(parent.name)) return;
      const heading = name === 'HeaderMark' && parent.name.startsWith('ATXHeading');
      const openingHeading = heading && parent.firstChild?.from === from;
      if ((openingHeading || bullet || numbered || name === 'QuoteMark') && !followsSpace(to))
        return;
      const blockPrefix = heading || bullet || taskMarker || name === 'QuoteMark';
      if (blockPrefix && !visual && !state.sliceDoc(to, state.doc.lineAt(to).to).trim()) return;
      const scope = blockPrefix ? state.doc.lineAt(from) : separator ? node : parent;
      // A newly entered block prefix takes effect at the end of the line. Moving
      // the caret back inside the line reveals the prefix in Markdown mode.
      if (
        selection.some(
          (range) =>
            range.from <= scope.to &&
            range.to >= scope.from &&
            !(blockPrefix && range.empty && range.head === scope.to),
        )
      )
        return;
      // Replacements spanning a line break must be block decorations.
      if (state.doc.lineAt(from).number === state.doc.lineAt(to).number) {
        if (numbered) return;
        const widget = taskMarker
          ? new MarkdownMarker(state.sliceDoc(from, to) === '[ ]' ? 'unchecked' : 'checked')
          : bullet && !parent.getChild('Task')
            ? new MarkdownMarker('bullet')
            : separator
              ? new MarkdownMarker('separator')
              : undefined;
        const end =
          openingHeading || name === 'QuoteMark'
            ? to + (/^[ \t]+/u.exec(state.sliceDoc(to, state.doc.lineAt(to).to))?.[0].length ?? 0)
            : to;
        hidden.push(Decoration.replace({ widget }).range(from, end));
      }
    },
  });
  return {
    decorations: Decoration.set(marks.concat(hidden), true),
    hidden: Decoration.set(hidden, true),
  };
}

const preview = ViewPlugin.fromClass(
  class {
    ranges;

    constructor(view: EditorView) {
      this.ranges = markdownDecorations(view.state, view.hasFocus);
    }

    update(update: ViewUpdate) {
      if (
        update.docChanged ||
        update.selectionSet ||
        update.focusChanged ||
        update.startState.facet(visualMarkdown) !== update.state.facet(visualMarkdown) ||
        update.startState.facet(markdownLabels) !== update.state.facet(markdownLabels) ||
        syntaxTree(update.startState) !== syntaxTree(update.state)
      ) {
        this.ranges = markdownDecorations(update.state, update.view.hasFocus);
      }
    }
  },
  { decorations: (plugin) => plugin.ranges.decorations },
);

export const liveMarkdown = [
  typedPairs,
  editorFocused,
  EditorView.focusChangeEffect.of((_state, focused) => focusChanged.of(focused)),
  fenceLayout,
  preview,
  EditorView.atomicRanges.of((view) =>
    view.state.facet(visualMarkdown)
      ? (view.plugin(preview)?.ranges.hidden ?? Decoration.none)
      : Decoration.none,
  ),
];

const blockPrefixes: Readonly<Record<string, string>> = {
  paragraph: '',
  bulletList: '- ',
  orderedList: '1. ',
  taskList: '- [ ] ',
  blockquote: '> ',
  codeBlock: '```\n\n```',
  horizontalRule: '---\n',
};

const inlineIcons: Record<string, string> = {
  Bold: 'bold',
  Italic: 'italic',
  Highlight: 'highlight',
  Strike: 'strikethrough',
  Code: 'code',
};
export function markdownCommands(
  items: EditorSuggestionMenuItem[],
  label: (key: string) => string = translateUi,
) {
  const { shades } = markdownPreviewLabels(label);
  const commands = items.flatMap((item) => {
    if (!('kind' in item) || typeof item.label !== 'string') return [];
    const prefix =
      item.kind === 'heading'
        ? `${'#'.repeat('level' in item ? item.level : 1)} `
        : blockPrefixes[item.kind];
    if (prefix === undefined) return [];
    return [
      {
        tone: '',
        label: item.label,
        prefix,
        kind: String(item.kind),
        aliases: item.kind,
        icon: String(item.icon ?? 'i-tabler-letter-t'),
        cursor: item.kind === 'codeBlock' ? 4 : prefix.length,
      },
    ];
  });

  for (const [kind, marker] of Object.entries({
    Bold: '**',
    Italic: '_',

    Strike: '~~',
    Code: '`',
  })) {
    commands.push({
      tone: '',
      label: label('taskMarkdown' + kind),
      prefix: marker + marker,
      kind,
      aliases: kind,
      icon: 'i-tabler-' + inlineIcons[kind],
      cursor: marker.length,
    });
  }
  for (const [kind, labelKey, icon] of [
    ['callout', 'taskMarkdownCallout', 'i-tabler-blockquote'],
    ['block', 'taskMarkdownBlock', 'i-tabler-square'],
    ['marker', 'taskMarkdownMarker', 'i-tabler-highlight'],
  ] as const) {
    for (const shade of ['note', 'success', 'info', 'warning', 'danger'] as const) {
      const tone = shade === 'note' ? '' : shade;
      const prefix =
        kind === 'marker'
          ? tone
            ? '==' + shade + ':=='
            : '===='
          : '> [!' + (kind === 'block' ? 'block-' : '') + shade + ']\n> ';
      const type = label(labelKey);
      commands.push({
        label: tone ? translateUi('taskMarkdownKindAndTone', type, shades[shade]) : type,
        prefix,
        icon,
        kind,
        aliases: [
          shade,
          shades[shade],
          kind === 'marker' ? label('taskMarkdownHighlight') : '',
        ].join(' '),
        cursor: kind === 'marker' ? prefix.length - 2 : prefix.length,
        tone,
      });
    }
  }
  return commands;
}
export type MarkdownCommand = ReturnType<typeof markdownCommands>[number];
export function markdownSlashCommands(
  items: EditorSuggestionMenuItem[],
  label?: (key: string) => string,
): CompletionSource {
  const commands = markdownCommands(items, label);
  return (context: CompletionContext) => {
    const line = context.state.doc.lineAt(context.pos);
    const request = /^\s*\/([^/\n]*)$/u.exec(line.text.slice(0, context.pos - line.from));
    if (!request || syntaxTree(context.state).resolveInner(context.pos, -1).name === 'CodeText') {
      return null;
    }
    const from = line.from + request[0].indexOf('/');
    const query = request[1]?.trim().toLocaleLowerCase() ?? '';
    return {
      from,
      filter: false,
      options: commands
        .filter(({ label, aliases }) => `${label} ${aliases}`.toLocaleLowerCase().includes(query))
        .map(({ label, prefix, cursor, icon, tone }) => ({
          label,
          type: icon,
          tone,
          apply(view, _option, start, end) {
            view.dispatch({
              changes: { from: start, to: end, insert: prefix },
              selection: { anchor: start + cursor },
              userEvent: 'input.complete',
            });
          },
        })),
    };
  };
}
